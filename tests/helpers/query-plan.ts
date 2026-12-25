import type { Store } from "../../src/server/store.js";

export interface QueryPlan {
  sql: string;
  steps: string[];
  detail: string;
}

/**
 * Captures every SQL statement `run` prepares on `store.db` and returns its
 * SQLite `EXPLAIN QUERY PLAN` output.
 */
export function explainPrepared(store: Pick<Store, "db">, run: () => void): QueryPlan[] {
  const seen = new Set<string>();
  const original = store.db.prepare.bind(store.db);
  store.db.prepare = ((sql: string) => {
    seen.add(sql);
    return original(sql);
  }) as typeof store.db.prepare;
  try {
    run();
  } finally {
    store.db.prepare = original;
  }
  const plans: QueryPlan[] = [];
  for (const sql of seen) {
    let rows: { detail: string }[];
    try {
      rows = original(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
    } catch {
      continue;
    }
    const steps = rows.map((row) => row.detail);
    plans.push({ sql, steps, detail: steps.join("\n") });
  }
  return plans;
}

/**
 * Tables that grow with household history, traffic, or messages and must never
 * suffer a full table `SCAN` in indexed query paths.
 */
export const GROWING_TABLES = new Set([
  "transcript_messages",
  "notification_events",
  "notification_ingestion",
  "run_settlements",
  "outbox",
  "delivered",
  "notification_batch_items",
  "submissions",
  "native_routine_runs",
  "bot_queue",
  "turn_usage",
  "action_confirmations",
  "approval_attribution",
  "retry_claims",
  "group_senders",
  "chat_presence",
  "sessions",
  "native_sessions",
  "native_flows",
  "native_codes",
  "push_action_tokens",
]);

const sqlKeywords = new Set([
  "where",
  "on",
  "join",
  "left",
  "inner",
  "cross",
  "order",
  "group",
  "limit",
  "set",
]);

/**
 * Extracts table names (resolving SQL table aliases when present) scanned by
 * `SCAN <table>` steps in a query plan, ignoring virtual table scans like `json_each`.
 */
export function fullTableScans(plan: QueryPlan): string[] {
  const aliases = new Map<string, string>();
  for (const match of plan.sql.matchAll(
    /\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)(?:\s+(?:AS\s+)?([a-z_][a-z0-9_]*))?/gi,
  )) {
    const table = match[1].toLowerCase();
    const alias = match[2]?.toLowerCase();
    if (alias && !sqlKeywords.has(alias)) aliases.set(alias, table);
  }
  const scanned: string[] = [];
  for (const step of plan.steps) {
    const match = /^SCAN\s+([a-z_][a-z0-9_]*)\b(?!\s+VIRTUAL TABLE|\s+CONSTANT|\s+SUBQUERY)/i.exec(
      step,
    );
    if (!match) continue;
    const target = match[1].toLowerCase();
    scanned.push(aliases.get(target) ?? target);
  }
  return scanned;
}

export function growingTableScans(
  plans: readonly QueryPlan[],
  { allow = new Set<string>() }: { allow?: ReadonlySet<string> } = {},
): { table: string; sql: string; detail: string }[] {
  const hits: { table: string; sql: string; detail: string }[] = [];
  for (const plan of plans) {
    for (const table of fullTableScans(plan)) {
      if (GROWING_TABLES.has(table) && !allow.has(table)) {
        hits.push({ table, sql: plan.sql, detail: plan.detail });
      }
    }
  }
  return hits;
}
