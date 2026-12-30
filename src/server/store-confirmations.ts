import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import {
  CONFIRMATION_KINDS,
  CONFIRMATION_LIMITS,
  type ActionConfirmation,
  type ConfirmationField,
  type ConfirmationKind,
  type ConfirmationStatus,
} from "../shared/confirmations.js";
import type { MessageOrigin } from "../shared/types.js";
import type { StoreDatabase } from "./store-database.js";
import { type PrivateOwner, readOrigin } from "./turn-privacy.js";

type ConfirmationRow = {
  id: string;
  bot_id: string;
  kind: ConfirmationKind;
  title: string;
  summary: string;
  target: string | null;
  payload_json: string;
  status: ConfirmationStatus;
  decided_by: string | null;
  decision_note: string | null;
  created_at: number;
  decided_at: number | null;
  approve_label: string | null;
  origin_json: string | null;
};

/** A confirmation with the hand-off that asked for it, which only `redactAgents` reads. */
export type StoredConfirmation = ActionConfirmation & { origin?: MessageOrigin };

function toConfirmation(row: ConfirmationRow, owner: string | undefined): StoredConfirmation {
  let fields: ConfirmationField[] = [];
  try {
    const parsed: unknown = JSON.parse(row.payload_json);
    if (Array.isArray(parsed)) {
      fields = (parsed as unknown[]).filter(
        (item): item is ConfirmationField =>
          !!item &&
          typeof item === "object" &&
          "label" in item &&
          "value" in item &&
          typeof item.label === "string" &&
          typeof item.value === "string",
      );
    }
  } catch {
    fields = [];
  }
  return {
    id: row.id,
    botId: row.bot_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    target: row.target,
    fields,
    status: row.status,
    decidedBy: row.decided_by,
    decisionNote: row.decision_note,
    createdAt: new Date(row.created_at).toISOString(),
    decidedAt: row.decided_at === null ? null : new Date(row.decided_at).toISOString(),
    ...(row.approve_label ? { approveLabel: row.approve_label } : {}),
    ...(row.origin_json ? { origin: readOrigin(row.origin_json, owner) } : {}),
  };
}

type Waiter = {
  resolve: (result: ActionConfirmation) => void;
  reject: (error: Error) => void;
};

export class ConfirmationRepository {
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly listeners = new Set<(confirmation: ActionConfirmation) => void>();

  constructor(
    private readonly database: StoreDatabase,
    private readonly privateOwner: PrivateOwner,
  ) {}
  private read(row: ConfirmationRow) {
    return toConfirmation(row, this.privateOwner(row.bot_id));
  }
  private get db() {
    return this.database.db;
  }

  onChange(listener: (confirmation: ActionConfirmation) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(confirmation: ActionConfirmation) {
    for (const listener of this.listeners) {
      try {
        listener(confirmation);
      } catch {
        /* Keep other listeners running. */
      }
    }
  }

  get(id: string): StoredConfirmation | undefined {
    const row = this.db.prepare("SELECT * FROM action_confirmations WHERE id=?").get(id) as
      | ConfirmationRow
      | undefined;
    return row ? this.read(row) : undefined;
  }

  /** A long queue for one assistant must not push another assistant off the widget. */
  firstPendingActions(botIds: readonly string[], mayNotRead: (origin?: MessageOrigin) => boolean) {
    const actions = new Map<string, { id: string; title: string }>();
    if (!botIds.length) return actions;
    const rows = this.db
      .prepare(`
      SELECT id,bot_id,title,origin_json FROM action_confirmations
      WHERE status='pending' AND bot_id IN (SELECT value FROM json_each(?))
      ORDER BY created_at ASC,id ASC
    `)
      .iterate(JSON.stringify(botIds)) as Iterable<
      Pick<ConfirmationRow, "id" | "bot_id" | "title" | "origin_json">
    >;
    for (const { id, bot_id, title, origin_json } of rows) {
      if (actions.has(bot_id)) continue;
      if (origin_json && mayNotRead(readOrigin(origin_json, this.privateOwner(bot_id)))) continue;
      actions.set(bot_id, { id, title });
      if (actions.size === botIds.length) break;
    }
    return actions;
  }

  listPendingForBots(botIds: readonly string[], limit = 100): StoredConfirmation[] {
    if (!botIds.length) return [];
    const placeholders = botIds.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM action_confirmations
         WHERE bot_id IN (${placeholders}) AND status='pending'
         ORDER BY created_at ASC, id ASC
         LIMIT ?`,
      )
      .all(...botIds, Math.max(1, Math.min(200, limit))) as ConfirmationRow[];
    return rows.map((row) => this.read(row));
  }

  createPending(input: {
    botId: string;
    kind: ConfirmationKind;
    title: string;
    summary: string;
    target?: string | null;
    fields?: ConfirmationField[];
    approveLabel?: string;
    /** The hand-off whose turn is asking, left out for any other turn. */
    origin?: MessageOrigin;
    now?: number;
  }): StoredConfirmation {
    if (!CONFIRMATION_KINDS.includes(input.kind))
      throw new InvalidInput("Choose a supported external action kind.");
    const title = input.title.trim();
    if (!title || title.length > CONFIRMATION_LIMITS.titleMax)
      throw new InvalidInput(
        `Confirmation title must be between 1 and ${CONFIRMATION_LIMITS.titleMax} characters.`,
      );
    const summary = input.summary.trim();
    if (!summary || summary.length > CONFIRMATION_LIMITS.summaryMax)
      throw new InvalidInput(
        `Confirmation summary must be between 1 and ${CONFIRMATION_LIMITS.summaryMax} characters.`,
      );
    const target = input.target?.trim()
      ? input.target.trim().slice(0, CONFIRMATION_LIMITS.targetMax)
      : null;
    const fields = (input.fields ?? [])
      .slice(0, CONFIRMATION_LIMITS.fieldsMax)
      .map((field) => ({
        label: field.label.trim().slice(0, CONFIRMATION_LIMITS.fieldLabelMax),
        value: field.value.trim().slice(0, CONFIRMATION_LIMITS.fieldValueMax),
      }))
      .filter((field) => field.label && field.value);
    const id = randomUUID();
    const now = input.now ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO action_confirmations(
          id,bot_id,kind,title,summary,target,payload_json,status,decided_by,decision_note,created_at,decided_at,
          approve_label,origin_json
        ) VALUES(?,?,?,?,?,?,?,'pending',NULL,NULL,?,NULL,?,?)`,
      )
      .run(
        id,
        input.botId,
        input.kind,
        title,
        summary,
        target,
        JSON.stringify(fields),
        now,
        input.approveLabel ?? null,
        input.origin ? JSON.stringify(input.origin) : null,
      );
    const created = this.get(id)!;
    this.emit(created);
    return created;
  }

  decide(
    botId: string,
    id: string,
    decision: "approved" | "declined",
    decidedBy: string,
    note?: string,
    now = Date.now(),
  ): StoredConfirmation {
    const existing = this.db
      .prepare("SELECT * FROM action_confirmations WHERE id=? AND bot_id=?")
      .get(id, botId) as ConfirmationRow | undefined;
    if (!existing) throw new NotFound("Confirmation request not found.");
    if (existing.status !== "pending")
      throw new Conflict("This confirmation request has already been decided.", "already_decided");
    const cleanNote = note?.trim()
      ? note.trim().slice(0, CONFIRMATION_LIMITS.decisionNoteMax)
      : null;
    this.db
      .prepare(
        `UPDATE action_confirmations
         SET status=?,decided_by=?,decision_note=?,decided_at=?
         WHERE id=? AND status='pending'`,
      )
      .run(decision, decidedBy, cleanNote, now, id);
    const updated = this.get(id)!;
    this.resolveWaiters(id, updated);
    this.emit(updated);
    return updated;
  }

  expire(id: string, now = Date.now()): ActionConfirmation | undefined {
    const existing = this.db.prepare("SELECT * FROM action_confirmations WHERE id=?").get(id) as
      | ConfirmationRow
      | undefined;
    if (!existing || existing.status !== "pending")
      return existing ? this.read(existing) : undefined;
    this.db
      .prepare(
        "UPDATE action_confirmations SET status='expired',decided_at=? WHERE id=? AND status='pending'",
      )
      .run(now, id);
    const updated = this.get(id)!;
    this.resolveWaiters(id, updated);
    this.emit(updated);
    return updated;
  }

  expireAllPending(now = Date.now()): number {
    const rows = this.db
      .prepare(
        "UPDATE action_confirmations SET status='expired',decided_at=? WHERE status='pending' RETURNING *",
      )
      .all(now) as ConfirmationRow[];
    for (const row of rows) {
      const updated = this.read(row);
      this.resolveWaiters(updated.id, updated);
      this.emit(updated);
    }
    return rows.length;
  }

  waitForDecision(
    id: string,
    signal?: AbortSignal,
    timeoutMs = 15 * 60_000,
  ): Promise<ActionConfirmation> {
    const existing = this.get(id);
    if (!existing) return Promise.reject(new NotFound("Confirmation request not found."));
    if (existing.status !== "pending") return Promise.resolve(existing);
    if (signal?.aborted) {
      const expired = this.expire(id);
      return Promise.resolve(expired ?? existing);
    }
    return new Promise<ActionConfirmation>((resolve, reject) => {
      const entry: Waiter = {
        resolve: (value) => {
          cleanup();
          resolve(value);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      let bucket = this.waiters.get(id);
      if (!bucket) {
        bucket = new Set();
        this.waiters.set(id, bucket);
      }
      bucket.add(entry);
      const timer = setTimeout(() => {
        const expired = this.expire(id);
        entry.resolve(expired ?? { ...existing, status: "expired" });
      }, timeoutMs);
      timer.unref?.();
      const onAbort = () => {
        const expired = this.expire(id);
        entry.resolve(expired ?? { ...existing, status: "expired" });
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        const current = this.waiters.get(id);
        current?.delete(entry);
        if (current && current.size === 0) this.waiters.delete(id);
      };
    });
  }

  private resolveWaiters(id: string, value: ActionConfirmation) {
    const bucket = this.waiters.get(id);
    if (!bucket) return;
    for (const waiter of [...bucket]) waiter.resolve(value);
  }

  forgetBot(botId: string, options?: { deferNotify?: boolean }): () => void {
    const now = Date.now();
    const pending = this.db
      .prepare("SELECT * FROM action_confirmations WHERE bot_id=? AND status='pending'")
      .all(botId) as ConfirmationRow[];
    this.db.prepare("DELETE FROM action_confirmations WHERE bot_id=?").run(botId);
    const expired = pending.map((row) => ({
      ...this.read(row),
      status: "expired" as const,
      decidedAt: new Date(now).toISOString(),
    }));
    const notify = () => {
      for (const item of expired) {
        this.resolveWaiters(item.id, item);
        this.emit(item);
      }
    };
    if (!options?.deferNotify) notify();
    return notify;
  }
}
