import { excerpt } from "../shared/event-copy.js";
import type { RoutineRunReceipt } from "../shared/experience.js";
import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import { assertRoutineGroupDeliveryAllowed } from "./credential-policy.js";
import {
  firstRoutineTime,
  nextRecurringRoutineTime,
  validateQuietHours,
  type NativeRoutineKind,
  type QuietHours,
} from "./native-routine-schedule.js";
import { ManagedBotRepository } from "./store-bots.js";
import type { StoreDatabase } from "./store-database.js";

export type { NativeRoutineKind, QuietHours } from "./native-routine-schedule.js";

export type NativeRoutineStatus = "running" | "completed" | "suppressed" | "failed" | "interrupted";
export type NativeRoutineTrigger = "scheduled" | "manual" | "catchup";
export type NativeRoutineMissedPolicy = "skip" | "run_once";

export interface NativeRoutine {
  id: string;
  botId: string;
  name: string;
  kind: NativeRoutineKind;
  scheduleExpr: string;
  timezone: string;
  prompt: string;
  scriptCommand: string | null;
  modelOverride: string | null;
  enabled: boolean;
  tryOnce: boolean;
  missedPolicy: NativeRoutineMissedPolicy;
  quietHours: QuietHours | null;
  deliverToGroupId: string | null;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: NativeRoutineStatus | null;
  createdAt: number;
  updatedAt: number;
}

export interface NativeRoutineRun {
  id: string;
  routineId: string;
  botId: string;
  trigger: NativeRoutineTrigger;
  status: NativeRoutineStatus;
  startedAt: number;
  finishedAt: number | null;
  outputText: string | null;
  error: string | null;
  delivered: boolean;
  skipReason: string | null;
}

type RoutineDefaults =
  | "id"
  | "timezone"
  | "prompt"
  | "scriptCommand"
  | "modelOverride"
  | "enabled"
  | "tryOnce"
  | "missedPolicy"
  | "quietHours"
  | "deliverToGroupId";
export type CreateNativeRoutine = Omit<
  NativeRoutine,
  RoutineDefaults | "nextRunAt" | "lastRunAt" | "lastStatus" | "createdAt" | "updatedAt"
> &
  Partial<Pick<NativeRoutine, RoutineDefaults>>;

export interface UpdateNativeRoutine {
  name: string;
  kind: NativeRoutineKind;
  scheduleExpr: string;
  timezone: string;
  prompt: string;
  scriptCommand: string | null;
  modelOverride: string | null;
  enabled: boolean;
  missedPolicy: NativeRoutineMissedPolicy;
  quietHours: QuietHours | null;
  deliverToGroupId: string | null;
}

export interface RoutineExtraMeta {
  provider?: string | null;
  skills?: string[];
  contextFrom?: string[] | null;
}

export interface SaveRoutineExtras {
  rooms?: readonly string[];
  meta?: RoutineExtraMeta;
}

const ROUTINE_ROOMS_PREFIX = "routine_rooms:";
const ROUTINE_META_PREFIX = "native_routine_meta:";

export type NativeTrial = { requestId: string; senderId: string; botId: string };
export type NativeRoutineClaim = { routine: NativeRoutine; run: NativeRoutineRun };
type RoutineRow = Omit<NativeRoutine, "enabled" | "tryOnce" | "quietHours"> & {
  enabled: number;
  tryOnce: number;
  quietHours: string | null;
};
type RunRow = Omit<NativeRoutineRun, "delivered"> & { delivered: number };

const routineColumns = `id,bot_id AS botId,name,kind,schedule_expr AS scheduleExpr,timezone,
  prompt,script_command AS scriptCommand,model_override AS modelOverride,enabled,try_once AS tryOnce,
  missed_policy AS missedPolicy,quiet_hours_json AS quietHours,deliver_to_group_id AS deliverToGroupId,
  next_run_at AS nextRunAt,last_run_at AS lastRunAt,last_status AS lastStatus,
  created_at AS createdAt,updated_at AS updatedAt`;
const runColumns = `id,routine_id AS routineId,bot_id AS botId,trigger,status,started_at AS startedAt,
  finished_at AS finishedAt,output_text AS outputText,error,delivered,skip_reason AS skipReason`;

function readRoutine({ enabled, tryOnce, quietHours, ...row }: RoutineRow): NativeRoutine {
  return {
    ...row,
    enabled: enabled === 1,
    tryOnce: tryOnce === 1,
    quietHours: quietHours === null ? null : (JSON.parse(quietHours) as QuietHours),
  };
}

function readRun(row: RunRow): NativeRoutineRun {
  return { ...row, delivered: row.delivered === 1 };
}

/** Validates that a routine has runnable work and that script-only (`noAgent`) routines name a script. */
export function assertValidRoutineBody(input: {
  prompt?: string | null;
  scriptCommand?: string | null;
  skills?: readonly string[] | null;
  noAgent?: boolean;
}): void {
  const hasScript = Boolean(input.scriptCommand?.trim());
  if (input.noAgent && !hasScript) {
    throw new InvalidInput(
      "Script-only routines require a script from this assistant's scripts directory.",
    );
  }
  if (!input.prompt?.trim() && !hasScript && !input.skills?.length) {
    throw new InvalidInput("Enter a routine prompt or script command.");
  }
}

export class NativeRoutineRepository {
  private readonly bots: ManagedBotRepository;

  constructor(private readonly database: StoreDatabase) {
    this.bots = new ManagedBotRepository(database);
  }

  private get db() {
    return this.database.db;
  }

  private write<T>(operation: () => T): T {
    return this.db.isTransaction ? operation() : this.database.transaction(operation);
  }

  create(input: CreateNativeRoutine, now = Date.now(), extras?: SaveRoutineExtras): NativeRoutine {
    const {
      id = randomUUID(),
      botId,
      name,
      kind,
      scheduleExpr,
      timezone = "UTC",
      prompt = "",
      scriptCommand = null,
      modelOverride = null,
      enabled = true,
      tryOnce = false,
      missedPolicy = "skip",
      quietHours = null,
      deliverToGroupId = null,
    } = input;
    assertValidRoutineBody({ prompt, scriptCommand, skills: extras?.meta?.skills });
    if (quietHours) validateQuietHours(quietHours);
    const firstRun = firstRoutineTime(kind, scheduleExpr.trim(), timezone, now);
    return this.write(() => {
      this.assertRoutineGroupDeliveryAllowed({ botId, deliverToGroupId });
      const row = this.db
        .prepare(`INSERT INTO native_routines(id,bot_id,name,kind,schedule_expr,timezone,prompt,script_command,
          model_override,enabled,try_once,missed_policy,quiet_hours_json,deliver_to_group_id,next_run_at,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${routineColumns}`)
        .get(
          id,
          botId,
          name,
          kind,
          scheduleExpr.trim(),
          timezone,
          prompt,
          scriptCommand,
          modelOverride,
          Number(enabled),
          Number(tryOnce),
          missedPolicy,
          quietHours === null ? null : JSON.stringify(quietHours),
          deliverToGroupId,
          enabled ? firstRun : null,
          now,
          now,
        ) as RoutineRow;
      if (extras?.rooms !== undefined) this.setRooms(row.id, extras.rooms);
      if (extras?.meta !== undefined) this.setMeta(row.id, extras.meta);
      return readRoutine(row);
    });
  }

  update(
    id: string,
    botId: string,
    input: UpdateNativeRoutine,
    now = Date.now(),
    extras?: SaveRoutineExtras,
  ): NativeRoutine {
    const scheduleExpr = input.scheduleExpr.trim();
    assertValidRoutineBody({
      prompt: input.prompt,
      scriptCommand: input.scriptCommand,
      skills: extras?.meta?.skills,
    });
    if (input.quietHours) validateQuietHours(input.quietHours);
    const firstRun = firstRoutineTime(input.kind, scheduleExpr, input.timezone, now);
    return this.write(() => {
      const existing = this.get(id);
      if (!existing || existing.botId !== botId) throw new NotFound("Routine not found.");
      this.assertRoutineGroupDeliveryAllowed({ botId, deliverToGroupId: input.deliverToGroupId });
      const row = this.db
        .prepare(
          `UPDATE native_routines
           SET name=?, kind=?, schedule_expr=?, timezone=?, prompt=?, script_command=?, model_override=?,
               enabled=?, missed_policy=?, quiet_hours_json=?, deliver_to_group_id=?, next_run_at=?, updated_at=?
           WHERE id=? AND bot_id=? RETURNING ${routineColumns}`,
        )
        .get(
          input.name,
          input.kind,
          scheduleExpr,
          input.timezone,
          input.prompt,
          input.scriptCommand,
          input.modelOverride,
          Number(input.enabled),
          input.missedPolicy,
          input.quietHours === null ? null : JSON.stringify(input.quietHours),
          input.deliverToGroupId,
          input.enabled ? firstRun : null,
          now,
          id,
          botId,
        ) as RoutineRow;
      if (extras?.rooms !== undefined) this.setRooms(id, extras.rooms);
      if (extras?.meta !== undefined) this.setMeta(id, extras.meta);
      return readRoutine(row);
    });
  }

  delete(id: string, botId?: string): boolean {
    return this.write(() => {
      const changes =
        botId === undefined
          ? this.db.prepare("DELETE FROM native_routines WHERE id=?").run(id).changes
          : this.db.prepare("DELETE FROM native_routines WHERE id=? AND bot_id=?").run(id, botId)
              .changes;
      if (Number(changes) === 0) return false;
      this.setRooms(id, []);
      this.setMeta(id, {});
      return true;
    });
  }

  setEnabled(id: string, botId: string, enabled: boolean, now = Date.now()): NativeRoutine {
    return this.write(() => {
      const existing = this.get(id);
      if (!existing || existing.botId !== botId) throw new NotFound("Routine not found.");
      const next = enabled
        ? firstRoutineTime(existing.kind, existing.scheduleExpr, existing.timezone, now)
        : null;
      const row = this.db
        .prepare(
          `UPDATE native_routines SET enabled=?, next_run_at=?, updated_at=?
           WHERE id=? AND bot_id=? RETURNING ${routineColumns}`,
        )
        .get(Number(enabled), next, now, id, botId) as RoutineRow;
      return readRoutine(row);
    });
  }

  getRooms(routine: Pick<NativeRoutine, "id" | "deliverToGroupId">): string[] {
    const row = this.db
      .prepare("SELECT value FROM metadata WHERE key=?")
      .get(`${ROUTINE_ROOMS_PREFIX}${routine.id}`) as { value: string } | undefined;
    if (row) {
      try {
        const parsed = JSON.parse(row.value) as unknown;
        if (Array.isArray(parsed)) {
          return [
            ...new Set(parsed.filter((item): item is string => typeof item === "string" && !!item)),
          ];
        }
      } catch {
        /* Fall back to deliverToGroupId. */
      }
    }
    return routine.deliverToGroupId ? [routine.deliverToGroupId] : [];
  }

  setRooms(routineId: string, roomIds: readonly string[]): void {
    const key = `${ROUTINE_ROOMS_PREFIX}${routineId}`;
    const unique = [...new Set(roomIds.filter((item) => !!item))];
    if (!unique.length) {
      this.db.prepare("DELETE FROM metadata WHERE key=?").run(key);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, JSON.stringify(unique));
  }

  getMeta(routineId: string): RoutineExtraMeta {
    const row = this.db
      .prepare("SELECT value FROM metadata WHERE key=?")
      .get(`${ROUTINE_META_PREFIX}${routineId}`) as { value: string } | undefined;
    if (!row) return {};
    try {
      const parsed = JSON.parse(row.value) as RoutineExtraMeta;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  setMeta(routineId: string, meta: RoutineExtraMeta): void {
    const key = `${ROUTINE_META_PREFIX}${routineId}`;
    const cleaned: RoutineExtraMeta = {
      ...(meta.provider ? { provider: meta.provider } : {}),
      ...(meta.skills?.length ? { skills: [...new Set(meta.skills)] } : {}),
      ...(meta.contextFrom?.length ? { contextFrom: [...new Set(meta.contextFrom)] } : {}),
    };
    if (!Object.keys(cleaned).length) {
      this.db.prepare("DELETE FROM metadata WHERE key=?").run(key);
      return;
    }
    this.db
      .prepare(
        "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, JSON.stringify(cleaned));
  }

  get(id: string): NativeRoutine | undefined {
    const row = this.db
      .prepare(`SELECT ${routineColumns} FROM native_routines WHERE id=?`)
      .get(id) as RoutineRow | undefined;
    return row && readRoutine(row);
  }

  list(botId: string): NativeRoutine[] {
    return (
      this.db
        .prepare(
          `SELECT ${routineColumns} FROM native_routines WHERE bot_id=? ORDER BY created_at,id`,
        )
        .all(botId) as RoutineRow[]
    ).map(readRoutine);
  }

  assertRoutineGroupDeliveryAllowed(
    routine: Pick<NativeRoutine, "botId" | "deliverToGroupId">,
  ): void {
    if (routine.deliverToGroupId === null) return;
    const bot = this.bots.getManagedBot(routine.botId);
    const credential = bot?.credentialId ? this.bots.getCredential(bot.credentialId) : undefined;
    assertRoutineGroupDeliveryAllowed(bot, credential);
  }

  /** A tick can accept a short polling delay. Earlier occurrences apply their missed policy. */
  claimDue(now: number, graceMs = 0): NativeRoutineClaim[] {
    return this.database.transaction(() => {
      const due = this.db
        .prepare(`SELECT ${routineColumns} FROM native_routines r
        WHERE enabled=1 AND next_run_at<=? AND NOT EXISTS (
          SELECT 1 FROM native_routine_runs WHERE routine_id=r.id AND status='running'
        ) ORDER BY next_run_at,id`)
        .all(now) as RoutineRow[];
      const claims: NativeRoutineClaim[] = [];
      for (const row of due) {
        const routine = readRoutine(row);
        const dueAt = routine.nextRunAt!;
        const earliest = now - graceMs;
        const { kind, scheduleExpr, timezone } = routine;
        const next =
          kind === "once"
            ? null
            : nextRecurringRoutineTime(kind, scheduleExpr, timezone, now, dueAt);
        const scheduled =
          dueAt >= earliest ||
          (kind !== "once" &&
            nextRecurringRoutineTime(kind, scheduleExpr, timezone, earliest - 1, dueAt) <= now);
        if (!scheduled && routine.missedPolicy === "skip") {
          this.setSchedule(routine.id, next, now);
          continue;
        }

        const nextRunAt = routine.tryOnce ? null : next;
        this.setSchedule(routine.id, nextRunAt, now);
        claims.push(
          this.claim(
            { ...routine, enabled: nextRunAt !== null, nextRunAt },
            scheduled ? "scheduled" : "catchup",
            now,
          ),
        );
      }
      return claims;
    });
  }

  trialReceipt(
    requestId: string,
    senderId: string,
    routineId: string,
    botId: string,
  ): RoutineRunReceipt | undefined {
    const row = this.db
      .prepare(`SELECT sender_id, routine_id, bot_id, run_id, started_at, finished_at, status, message
      FROM native_trial_receipts WHERE request_id=?`)
      .get(requestId) as
      | {
          sender_id: string;
          routine_id: string;
          bot_id: string;
          run_id: string | null;
          started_at: number | null;
          finished_at: number | null;
          status: RoutineRunReceipt["status"];
          message: string | null;
        }
      | undefined;
    if (!row) return;
    if (row.sender_id !== senderId || row.routine_id !== routineId || row.bot_id !== botId)
      throw new Conflict("This run request ID belongs to a different routine or person.");
    const next = row.status === "skipped" ? this.get(routineId)?.nextRunAt : undefined;
    return {
      requestId,
      routineId,
      botId,
      status: row.status,
      startedAt: row.started_at === null ? "" : new Date(row.started_at).toISOString(),
      ...(row.run_id && { executionId: row.run_id }),
      ...(row.message && { message: row.message }),
      ...(row.finished_at !== null && { finishedAt: new Date(row.finished_at).toISOString() }),
      ...(row.status === "uncertain" && { ownerStatus: "unknown" }),
      ...(next != null && { nextRunAt: new Date(next).toISOString() }),
    };
  }

  claimManual(id: string, now: number, trial?: NativeTrial): NativeRoutineClaim {
    return this.database.transaction(() => {
      const routine = this.get(id);
      if (!routine) throw new NotFound("Routine not found.");
      if (
        this.db
          .prepare("SELECT 1 FROM native_routine_runs WHERE routine_id=? AND status='running'")
          .get(id)
      )
        throw new Conflict("This routine already has a running execution.");
      this.assertRoutineGroupDeliveryAllowed(routine);
      if (routine.kind === "once" || routine.tryOnce) {
        this.setSchedule(id, null, now);
        routine.enabled = false;
        routine.nextRunAt = null;
      }
      const claim = this.claim(routine, "manual", now);
      if (trial) {
        if (trial.botId !== routine.botId) throw new NotFound("Routine not found.");
        // The unique request ID and scheduler claim commit together, before any work starts.
        const inserted = this.db
          .prepare(`INSERT INTO native_trial_receipts
          (request_id,bot_id,routine_id,sender_id,run_id,started_at,status,message)
          VALUES(?,?,?,?,?,?,'accepted',NULL) ON CONFLICT(request_id) DO NOTHING`)
          .run(trial.requestId, routine.botId, id, trial.senderId, claim.run.id, now);
        if (!inserted.changes) throw new Conflict("This run request ID is already in use.");
      }
      return claim;
    });
  }

  private setSchedule(id: string, next: number | null, now: number): void {
    this.db
      .prepare("UPDATE native_routines SET enabled=?,next_run_at=?,updated_at=? WHERE id=?")
      .run(Number(next !== null), next, now, id);
  }

  private claim(
    routine: NativeRoutine,
    trigger: NativeRoutineTrigger,
    now: number,
  ): NativeRoutineClaim {
    const row = this.db
      .prepare(`INSERT INTO native_routine_runs(id,routine_id,bot_id,trigger,status,started_at)
      VALUES(?,?,?,?,'running',?) RETURNING ${runColumns}`)
      .get(randomUUID(), routine.id, routine.botId, trigger, now) as RunRow;
    this.db
      .prepare(
        "UPDATE native_routines SET last_run_at=?,last_status='running',updated_at=? WHERE id=?",
      )
      .run(now, now, routine.id);
    return {
      routine: { ...routine, lastRunAt: now, lastStatus: "running", updatedAt: now },
      run: readRun(row),
    };
  }

  /** Only the scheduler owner should call this, once on startup before it launches work. */
  recoverInterruptedRuns(now = Date.now()): number {
    return this.database.transaction(() => {
      this.db
        .prepare(`UPDATE native_routines SET last_status='interrupted',updated_at=?
        WHERE id IN (SELECT routine_id FROM native_routine_runs WHERE status='running')`)
        .run(now);
      this.db
        .prepare(`UPDATE native_trial_receipts SET status='failed',finished_at=?,
        message='Scheduler restarted during execution.' WHERE status='accepted'`)
        .run(now);
      return Number(
        this.db
          .prepare(`UPDATE native_routine_runs SET status='interrupted',finished_at=?,
        error='Scheduler restarted during execution.' WHERE status='running'`)
          .run(now).changes,
      );
    });
  }

  recordCompletion(runId: string, now: number, outputText: string, delivered: boolean) {
    return this.settle(runId, "completed", now, outputText, null, delivered);
  }

  recordSuppressed(runId: string, now: number, outputText: string | null, reason: string) {
    return this.settle(runId, "suppressed", now, outputText, null, false, reason);
  }

  recordFailure(runId: string, now: number, error: string, outputText: string | null = null) {
    return this.settle(runId, "failed", now, outputText, error, false);
  }

  recordInterrupted(runId: string, now: number, error: string) {
    return this.settle(runId, "interrupted", now, null, error, false);
  }

  private settle(
    runId: string,
    status: Exclude<NativeRoutineStatus, "running">,
    now: number,
    outputText: string | null,
    error: string | null,
    delivered: boolean,
    skipReason: string | null = null,
  ): NativeRoutineRun | undefined {
    return this.database.transaction(() => {
      const row = this.db
        .prepare(`UPDATE native_routine_runs SET status=?,finished_at=?,output_text=?,error=?,delivered=?,skip_reason=?
        WHERE id=? AND status='running' RETURNING ${runColumns}`)
        .get(status, now, outputText, error, Number(delivered), skipReason, runId) as
        | RunRow
        | undefined;
      if (!row) return;
      if (row.trigger === "manual") {
        const result =
          status === "completed" ? "completed" : status === "suppressed" ? "skipped" : "failed";
        const message = skipReason ?? error ?? (outputText ? excerpt(outputText, 240) : null);
        this.db
          .prepare(
            "UPDATE native_trial_receipts SET status=?,finished_at=?,message=? WHERE run_id=?",
          )
          .run(result, now, message, runId);
      }
      this.db
        .prepare("UPDATE native_routines SET last_status=?,updated_at=? WHERE id=?")
        .run(status, now, row.routineId);
      return readRun(row);
    });
  }

  isRunRunning(runId: string): boolean {
    return (
      this.db
        .prepare("SELECT 1 FROM native_routine_runs WHERE id=? AND status='running'")
        .get(runId) !== undefined
    );
  }

  getRun(botId: string, routineId: string, runId: string): NativeRoutineRun | undefined {
    const row = this.db
      .prepare(
        `SELECT ${runColumns} FROM native_routine_runs WHERE id=? AND routine_id=? AND bot_id=?`,
      )
      .get(runId, routineId, botId) as RunRow | undefined;
    return row && readRun(row);
  }

  contextOutput(botId: string, routineId: string): string | undefined {
    // Empty and in-progress runs count toward the three-run lookback.
    const rows = this.db
      .prepare(`SELECT output_text AS outputText FROM native_routine_runs
        WHERE routine_id=? AND bot_id=? ORDER BY started_at DESC,rowid DESC LIMIT 3`)
      .all(routineId, botId) as { outputText: string | null }[];
    return rows.find((row) => row.outputText?.trim())?.outputText ?? undefined;
  }

  listRuns(routineId: string, sinceMs?: number, limit = 100): NativeRoutineRun[] {
    const sinceClause = sinceMs === undefined ? "" : " AND started_at>=?";
    const statement = this.db.prepare(`SELECT ${runColumns} FROM native_routine_runs
      WHERE routine_id=?${sinceClause}
        AND (
          id IN (
            SELECT id FROM native_routine_runs
            WHERE routine_id=?${sinceClause}
            ORDER BY started_at DESC,rowid DESC LIMIT ?
          )
          OR EXISTS (
            SELECT 1 FROM saved_items s
            WHERE json_valid(s.value)
              AND json_extract(s.value,'$.kind')='routine'
              AND json_extract(s.value,'$.botId')=native_routine_runs.bot_id
              AND json_extract(s.value,'$.routineId')=native_routine_runs.routine_id
              AND json_extract(s.value,'$.resultId')=native_routine_runs.id
          )
        )
      ORDER BY started_at DESC,rowid DESC`);
    const rows =
      sinceMs === undefined
        ? statement.all(routineId, routineId, limit)
        : statement.all(routineId, sinceMs, routineId, sinceMs, limit);
    return (rows as RunRow[]).map(readRun);
  }

  forgetBot(botId: string): void {
    this.write(() => {
      const ids = (
        this.db.prepare("SELECT id FROM native_routines WHERE bot_id=?").all(botId) as {
          id: string;
        }[]
      ).map((row) => row.id);
      for (const id of ids) {
        this.setRooms(id, []);
        this.setMeta(id, {});
      }
      this.db.prepare("DELETE FROM native_routines WHERE bot_id=?").run(botId);
    });
  }
}
