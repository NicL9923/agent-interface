import type { StoreDatabase } from "./store-database.js";

export interface PersistedHarnessSession {
  botId: string;
  harness: string;
  model: string;
  providerSessionId: string;
  baseFingerprint: string;
  lastSeq: number;
  contextTokens: number | null;
  contextWindow: number | null;
  syncedMemoryHash: string;
  syncedTasksHash: string;
  /** Turns whose rows sit above `lastSeq` that the session already took part in (see LiveSessionInfo). */
  seenRunIds?: string[];
  updatedAt: number;
}

export interface SessionCheckpointSummary {
  botId: string;
  throughSeq: number;
  summaryMarkdown: string;
  updatedAt: number;
}

type PersistedSessionRow = {
  bot_id: string;
  harness: string;
  model: string;
  provider_session_id: string;
  base_fingerprint: string;
  last_seq: number;
  context_tokens: number | null;
  context_window: number | null;
  synced_memory_hash: string;
  synced_tasks_hash: string;
  seen_run_ids?: string | null;
  updated_at: number;
};

type SummaryRow = {
  bot_id: string;
  through_seq: number;
  summary_markdown: string;
  updated_at: number;
};

function toSession(row: PersistedSessionRow): PersistedHarnessSession {
  return {
    botId: row.bot_id,
    harness: row.harness,
    model: row.model,
    providerSessionId: row.provider_session_id,
    baseFingerprint: row.base_fingerprint,
    lastSeq: row.last_seq,
    contextTokens: row.context_tokens,
    contextWindow: row.context_window,
    syncedMemoryHash: row.synced_memory_hash,
    syncedTasksHash: row.synced_tasks_hash,
    seenRunIds: parseRunIds(row.seen_run_ids),
    updatedAt: row.updated_at,
  };
}

function parseRunIds(text: string | null | undefined): string[] {
  try {
    const value: unknown = JSON.parse(text || "[]");
    return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function toSummary(row: SummaryRow): SessionCheckpointSummary {
  return {
    botId: row.bot_id,
    throughSeq: row.through_seq,
    summaryMarkdown: row.summary_markdown,
    updatedAt: row.updated_at,
  };
}

/**
 * Durable harness session state and rolling episodic checkpoint summaries per assistant.
 * Allows provider sessions to be resumed across idle reaps, LRU evictions, and server restarts,
 * and supplies structured continuity when rotating to a fresh session or switching harnesses.
 */
export class SessionStateRepository {
  constructor(private readonly database: StoreDatabase) {}

  private get db() {
    return this.database.db;
  }

  getSession(botId: string): PersistedHarnessSession | undefined {
    const row = this.db.prepare("SELECT * FROM bot_harness_sessions WHERE bot_id=?").get(botId) as
      | PersistedSessionRow
      | undefined;
    return row ? toSession(row) : undefined;
  }

  saveSession(
    input: Omit<PersistedHarnessSession, "updatedAt"> & { updatedAt?: number },
  ): PersistedHarnessSession {
    const updatedAt = input.updatedAt ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO bot_harness_sessions(
          bot_id, harness, model, provider_session_id, base_fingerprint,
          last_seq, context_tokens, context_window, synced_memory_hash, synced_tasks_hash,
          seen_run_ids, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(bot_id) DO UPDATE SET
          harness=excluded.harness,
          model=excluded.model,
          provider_session_id=excluded.provider_session_id,
          base_fingerprint=excluded.base_fingerprint,
          last_seq=excluded.last_seq,
          context_tokens=excluded.context_tokens,
          context_window=excluded.context_window,
          synced_memory_hash=excluded.synced_memory_hash,
          synced_tasks_hash=excluded.synced_tasks_hash,
          seen_run_ids=excluded.seen_run_ids,
          updated_at=excluded.updated_at`,
      )
      .run(
        input.botId,
        input.harness,
        input.model,
        input.providerSessionId,
        input.baseFingerprint,
        input.lastSeq,
        input.contextTokens,
        input.contextWindow,
        input.syncedMemoryHash,
        input.syncedTasksHash,
        JSON.stringify(input.seenRunIds ?? []),
        updatedAt,
      );
    return { ...input, updatedAt };
  }

  updateSessionProgress(
    botId: string,
    patch: {
      providerSessionId?: string;
      lastSeq?: number;
      contextTokens?: number | null;
      contextWindow?: number | null;
      syncedMemoryHash?: string;
      syncedTasksHash?: string;
      updatedAt?: number;
    },
  ): void {
    const existing = this.getSession(botId);
    if (!existing) return;
    this.saveSession({
      ...existing,
      ...(patch.providerSessionId !== undefined
        ? { providerSessionId: patch.providerSessionId }
        : {}),
      ...(patch.lastSeq !== undefined ? { lastSeq: patch.lastSeq } : {}),
      ...(patch.contextTokens !== undefined ? { contextTokens: patch.contextTokens } : {}),
      ...(patch.contextWindow !== undefined ? { contextWindow: patch.contextWindow } : {}),
      ...(patch.syncedMemoryHash !== undefined ? { syncedMemoryHash: patch.syncedMemoryHash } : {}),
      ...(patch.syncedTasksHash !== undefined ? { syncedTasksHash: patch.syncedTasksHash } : {}),
      updatedAt: patch.updatedAt ?? Date.now(),
    });
  }

  clearSession(botId: string): void {
    this.db.prepare("DELETE FROM bot_harness_sessions WHERE bot_id=?").run(botId);
  }

  getSummary(botId: string): SessionCheckpointSummary | undefined {
    const row = this.db.prepare("SELECT * FROM bot_session_summaries WHERE bot_id=?").get(botId) as
      | SummaryRow
      | undefined;
    return row ? toSummary(row) : undefined;
  }

  saveSummary(
    botId: string,
    throughSeq: number,
    summaryMarkdown: string,
    updatedAt = Date.now(),
  ): SessionCheckpointSummary {
    const trimmed = summaryMarkdown.trim();
    this.db
      .prepare(
        `INSERT INTO bot_session_summaries(bot_id, through_seq, summary_markdown, updated_at)
        VALUES(?,?,?,?)
        ON CONFLICT(bot_id) DO UPDATE SET
          through_seq=excluded.through_seq,
          summary_markdown=excluded.summary_markdown,
          updated_at=excluded.updated_at`,
      )
      .run(botId, throughSeq, trimmed, updatedAt);
    return { botId, throughSeq, summaryMarkdown: trimmed, updatedAt };
  }

  clearSummary(botId: string): void {
    this.db.prepare("DELETE FROM bot_session_summaries WHERE bot_id=?").run(botId);
  }

  forgetBot(botId: string): void {
    this.db.prepare("DELETE FROM bot_harness_sessions WHERE bot_id=?").run(botId);
    this.db.prepare("DELETE FROM bot_session_summaries WHERE bot_id=?").run(botId);
  }
}
