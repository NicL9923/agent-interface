import { excerpt } from "../shared/event-copy.js";
import type { RoutineRunReceipt } from "../shared/experience.js";
import { randomUUID } from "node:crypto";
import { Conflict, InvalidInput, NotFound } from "../shared/errors.js";
import { assertRoutineGroupDeliveryAllowed } from "./credential-policy.js";
import {
  firstRoutineTime,
  isInQuietHours,
  nextRecurringRoutineTime,
  validateQuietHours,
  type NativeRoutineKind,
  type QuietHours,
} from "./native-routine-schedule.js";
import { ManagedBotRepository } from "./store-bots.js";
import type { StoreDatabase } from "./store-database.js";
import {
  getRoutineCreateReceipt,
  writeRoutineCreateReceipt,
  writeRoutineRecipients,
} from "./store-routines.js";
import type { FileRef, RoutineCreateReceipt } from "../shared/types.js";

export type { NativeRoutineKind, QuietHours } from "./native-routine-schedule.js";

/** "missed" is stored as suppressed plus a native_missed_runs row. */
export type NativeRoutineStatus =
  | "running"
  | "completed"
  | "suppressed"
  | "failed"
  | "interrupted"
  | "missed";
export type NativeRoutineTrigger = "scheduled" | "manual" | "catchup";
export type NativeRoutineMissedPolicy = "skip" | "run_once";

export interface NativeRoutine {
  revision: number;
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
  /** The owner's allowance for unattended runs to fill saved logins and change things. */
  allowUnattendedActions: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  lastStatus: NativeRoutineStatus | null;
  createdAt: number;
  updatedAt: number;
}

export interface RoutineRoomPost {
  routineId: string;
  routineName: string;
  botId: string;
  text: string;
  files?: FileRef[];
  mayAct: boolean;
  privateOwner?: string;
}

export interface RoutineRoomDelivery {
  runId: string;
  roomId: string;
  messageId: string;
  post: RoutineRoomPost;
  attempts: number;
  createdAt: number;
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

export type NativeRoutineRunSummary = Omit<NativeRoutineRun, "outputText"> & {
  outputHead: string | null;
};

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
  | "deliverToGroupId"
  | "allowUnattendedActions";
export type CreateNativeRoutine = Omit<
  NativeRoutine,
  | RoutineDefaults
  | "revision"
  | "nextRunAt"
  | "lastRunAt"
  | "lastStatus"
  | "createdAt"
  | "updatedAt"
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
  /** Left out keeps the stored choice. */
  allowUnattendedActions?: boolean;
}

export interface RoutineExtraMeta {
  provider?: string | null;
  skills?: string[];
  contextFrom?: string[] | null;
  /** The member who last saved this routine's script, after confirming it was them. */
  scriptAuthorId?: string;
}

export interface SaveRoutineExtras {
  expectedRevision?: number;
  rooms?: readonly string[];
  meta?: RoutineExtraMeta;
  /** On an update, ends the unattended permission of the routines that read this one. */
  revokeReaders?: boolean;
  /** When set, commits routine recipients inside the same SQLite transaction as the routine. */
  recipientIds?: readonly string[];
  /** When set on create, records the idempotent creation receipt inside the same transaction. */
  createReceipt?: RoutineCreateReceipt;
}

const ROUTINE_ROOMS_PREFIX = "routine_rooms:";
const ROUTINE_META_PREFIX = "native_routine_meta:";
const LAST_SCHEDULED_BOT = "native_routine_last_scheduled_bot";

export type NativeTrial = { requestId: string; senderId: string; botId: string };
export type NativeRoutineClaim = {
  routine: NativeRoutine;
  run: NativeRoutineRun;
  /** When a scheduled occurrence came due. Absent for a manual run. */
  dueAt?: number;
  /** Already eligible on an earlier poll, delayed only by the concurrency limit. */
  deferred?: boolean;
};
/** What one poll found: runs to start, and occurrences that are too late to start. */
export type NativeRoutineDue = { claims: NativeRoutineClaim[]; missed: NativeRoutineClaim[] };
const missedReason = "WildBots was not running when it was due, so it did not run.";
const restartReason = "Scheduler restarted during execution.";
/** How long a run a restart cut off can have covered: the scheduler's own limit on one run. */
const CUT_OFF_COVERS_MS = 15 * 60_000;
/** Skipped occurrences looked at for one that was owed. Over a week of one a minute. */
const SKIPPED_CHECKED = 10_000;

/** Whether quiet hours would hold a run of this routine at that time. */
export type QuietAt = (routine: NativeRoutine, at: number) => boolean;
const ownQuietHours: QuietAt = ({ quietHours, timezone }, at) =>
  quietHours !== null && isInQuietHours(quietHours, timezone, at);
type RoutineRow = Omit<
  NativeRoutine,
  "enabled" | "tryOnce" | "quietHours" | "allowUnattendedActions"
> & {
  allowUnattendedActions: number;
  enabled: number;
  tryOnce: number;
  quietHours: string | null;
};
type RunRow = Omit<NativeRoutineRun, "delivered"> & { delivered: number };
type RunSummaryRow = Omit<NativeRoutineRunSummary, "delivered"> & { delivered: number };

const LIST_OUTPUT_HEAD_CHARS = 4096;
const routineColumns = `id,revision,bot_id AS botId,name,kind,schedule_expr AS scheduleExpr,timezone,
  prompt,script_command AS scriptCommand,model_override AS modelOverride,enabled,try_once AS tryOnce,
  missed_policy AS missedPolicy,quiet_hours_json AS quietHours,deliver_to_group_id AS deliverToGroupId,
  next_run_at AS nextRunAt,last_run_at AS lastRunAt,last_status AS lastStatus,
  created_at AS createdAt,updated_at AS updatedAt,unattended_actions AS allowUnattendedActions`;
const runColumns = `id,routine_id AS routineId,bot_id AS botId,trigger,status,started_at AS startedAt,
  finished_at AS finishedAt,output_text AS outputText,error,delivered,skip_reason AS skipReason`;
/** SQL predicate matching routine runs that never actually ran (stored as suppressed + native_missed_runs). */
export const isMissedRoutineRunSql = (alias = "native_routine_runs") =>
  `EXISTS(SELECT 1 FROM native_missed_runs m WHERE m.run_id=${alias}.id)`;
const isMissed = isMissedRoutineRunSql();
/** `runColumns` for reads, where a missed run is told apart from one that was suppressed. */
const readColumns = runColumns.replace(
  "status,",
  `CASE WHEN ${isMissed} THEN 'missed' ELSE status END AS status,`,
);
const readListColumns = readColumns.replace(
  "output_text AS outputText,",
  `substr(output_text,1,${LIST_OUTPUT_HEAD_CHARS}) AS outputHead,`,
);

function readRoutine({ enabled, tryOnce, quietHours, ...row }: RoutineRow): NativeRoutine {
  return {
    ...row,
    allowUnattendedActions: row.allowUnattendedActions === 1,
    enabled: enabled === 1,
    tryOnce: tryOnce === 1,
    quietHours: quietHours === null ? null : (JSON.parse(quietHours) as QuietHours),
  };
}

function readRun(row: RunRow): NativeRoutineRun {
  return { ...row, delivered: row.delivered === 1 };
}

function readRunSummary(row: RunSummaryRow): NativeRoutineRunSummary {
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

export function assertRoutineRevision(current: number | undefined, expected: number | undefined) {
  if (expected !== undefined && current !== expected)
    throw new Conflict(
      "This routine changed since you opened it. Copy any edits you want to keep, then reopen the routine to see the latest version.",
      "routine_conflict",
    );
}

export class NativeRoutineRepository {
  private readonly bots: ManagedBotRepository;

  constructor(private readonly database: StoreDatabase) {
    this.bots = new ManagedBotRepository(database);
  }

  private get db() {
    return this.database.db;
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
      allowUnattendedActions = false,
    } = input;
    assertValidRoutineBody({
      prompt,
      scriptCommand,
      ...(extras?.meta?.skills !== undefined ? { skills: extras.meta.skills } : {}),
    });
    if (quietHours) validateQuietHours(quietHours);
    const firstRun = firstRoutineTime(kind, scheduleExpr.trim(), timezone, now);
    return this.database.transaction(() => {
      if (extras?.createReceipt) {
        const existingReceipt = getRoutineCreateReceipt(
          this.database,
          extras.createReceipt.requestId,
        );
        if (existingReceipt) {
          if (
            existingReceipt.creatorId !== extras.createReceipt.creatorId ||
            existingReceipt.payloadHash !== extras.createReceipt.payloadHash
          ) {
            throw new Conflict(
              "This routine request ID was already used for a different routine.",
              "routine_request_conflict",
            );
          }
          const existingRoutine = this.get(existingReceipt.routineId);
          if (!existingRoutine || existingRoutine.botId !== existingReceipt.botId) {
            throw new Conflict(
              "That routine was already created and has since been removed.",
              "routine_request_deleted",
            );
          }
          return existingRoutine;
        }
      }
      this.assertRoutineGroupDeliveryAllowed({ botId, deliverToGroupId });
      const row = this.db
        .prepare(`INSERT INTO native_routines(id,bot_id,name,kind,schedule_expr,timezone,prompt,script_command,
          model_override,enabled,try_once,missed_policy,quiet_hours_json,deliver_to_group_id,next_run_at,created_at,updated_at,
          unattended_actions) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING ${routineColumns}`)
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
          Number(allowUnattendedActions),
        ) as RoutineRow;
      if (extras?.rooms !== undefined) this.setRooms(row.id, extras.rooms);
      if (extras?.meta !== undefined) this.setMeta(row.id, extras.meta);
      if (extras?.recipientIds !== undefined)
        writeRoutineRecipients(this.database, botId, row.id, extras.recipientIds);
      if (extras?.createReceipt)
        writeRoutineCreateReceipt(this.database, {
          requestId: extras.createReceipt.requestId,
          creatorId: extras.createReceipt.creatorId,
          botId,
          routineId: row.id,
          payloadHash: extras.createReceipt.payloadHash,
          createdAt: now,
        });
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
      ...(extras?.meta?.skills !== undefined ? { skills: extras.meta.skills } : {}),
    });
    if (input.quietHours) validateQuietHours(input.quietHours);
    const firstRun = firstRoutineTime(input.kind, scheduleExpr, input.timezone, now);
    return this.database.transaction(() => {
      const existing = this.get(id);
      if (!existing || existing.botId !== botId) throw new NotFound("Routine not found.");
      assertRoutineRevision(existing.revision, extras?.expectedRevision);
      this.assertRoutineGroupDeliveryAllowed({ botId, deliverToGroupId: input.deliverToGroupId });
      const scheduleUnchanged =
        existing.enabled === input.enabled &&
        existing.kind === input.kind &&
        existing.scheduleExpr === scheduleExpr &&
        existing.timezone === input.timezone;
      const nextRunAt = !input.enabled
        ? null
        : scheduleUnchanged && existing.nextRunAt !== null
          ? existing.nextRunAt
          : firstRun;
      const row = this.db
        .prepare(
          `UPDATE native_routines
           SET revision=revision+1, deferred_due_at=CASE WHEN ? THEN deferred_due_at END,
               name=?, kind=?, schedule_expr=?, timezone=?, prompt=?, script_command=?, model_override=?,
               enabled=?, missed_policy=?, quiet_hours_json=?, deliver_to_group_id=?, next_run_at=?, updated_at=?,
               unattended_actions=COALESCE(?, unattended_actions)
           WHERE id=? AND bot_id=? RETURNING ${routineColumns}`,
        )
        .get(
          Number(scheduleUnchanged),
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
          nextRunAt,
          now,
          input.allowUnattendedActions === undefined ? null : Number(input.allowUnattendedActions),
          id,
          botId,
        ) as RoutineRow;
      if (extras?.rooms !== undefined) this.setRooms(id, extras.rooms);
      if (extras?.meta !== undefined) this.setMeta(id, extras.meta);
      if (extras?.revokeReaders) this.revokeReadersOf(botId, id);
      if (extras?.recipientIds !== undefined)
        writeRoutineRecipients(this.database, botId, id, extras.recipientIds);
      return readRoutine(row);
    });
  }

  delete(id: string, botId?: string): boolean {
    return this.database.transaction(() => {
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
    return this.database.transaction(() => {
      const existing = this.get(id);
      if (!existing || existing.botId !== botId) throw new NotFound("Routine not found.");
      const next = !enabled
        ? null
        : existing.enabled && existing.nextRunAt !== null
          ? existing.nextRunAt
          : firstRoutineTime(existing.kind, existing.scheduleExpr, existing.timezone, now);
      const row = this.db
        .prepare(
          `UPDATE native_routines SET revision=revision+?, deferred_due_at=CASE WHEN ? THEN deferred_due_at END,
               enabled=?, next_run_at=?, updated_at=?
           WHERE id=? AND bot_id=? RETURNING ${routineColumns}`,
        )
        .get(
          Number(existing.enabled !== enabled),
          Number(enabled),
          Number(enabled),
          next,
          now,
          id,
          botId,
        ) as RoutineRow;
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

  /**
   * Ends the unattended permission of every routine of this assistant that reads what `routineId`
   * last said, directly or through another routine.
   */
  revokeReadersOf(botId: string, routineId: string): void {
    this.database.transaction(() => {
      const readers = this.list(botId).map(({ id }) => ({
        id,
        reads: this.getMeta(id).contextFrom ?? [],
      }));
      const changed = new Set([routineId]);
      for (let size = 0; size !== changed.size;) {
        size = changed.size;
        for (const { id, reads } of readers)
          if (reads.some((source) => changed.has(source))) changed.add(id);
      }
      changed.delete(routineId);
      const revoke = this.db.prepare(
        "UPDATE native_routines SET unattended_actions=0,revision=revision+1 WHERE id=? AND unattended_actions=1",
      );
      for (const id of changed) revoke.run(id);
    });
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
      ...(meta.scriptAuthorId ? { scriptAuthorId: meta.scriptAuthorId } : {}),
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

  /** The saved accounts that enabled routines need a model from. A script-only routine needs none. */
  credentialIdsInUse(): string[] {
    const sql = `WITH active AS (SELECT b.credential_id,coalesce(b.fallbacks,(SELECT fallbacks FROM household_routing)) AS backups
        FROM managed_bots b JOIN native_routines r ON b.id=r.bot_id
        WHERE r.enabled=1 AND trim(r.prompt)<>'' AND b.archived_at IS NULL)
      SELECT credential_id AS id FROM active
      UNION SELECT json_extract(value,'$.credentialId') FROM active,json_each(active.backups)`;
    return (this.db.prepare(sql).all() as { id: string }[]).map((row) => row.id);
  }

  assertRoutineGroupDeliveryAllowed(
    routine: Pick<NativeRoutine, "botId" | "deliverToGroupId">,
  ): void {
    if (routine.deliverToGroupId === null) return;
    const bot = this.bots.getManagedBot(routine.botId);
    const credential = bot?.credentialId ? this.bots.getCredential(bot.credentialId) : undefined;
    assertRoutineGroupDeliveryAllowed(bot, credential);
  }

  /**
   * A tick accepts lateness up to `graceMs`. Earlier occurrences apply their missed policy:
   * "run_once" catches up, and "skip" records a missed run, so a routine never vanishes unsaid.
   */
  claimDue(
    now: number,
    graceMs = 0,
    isQuiet: QuietAt = ownQuietHours,
    canRun?: (routine: NativeRoutine) => boolean,
    maxScheduledRuns = Infinity,
  ): NativeRoutineDue {
    return this.database.transaction(() => {
      const { active } = this.db
        .prepare(
          "SELECT count(*) AS active FROM native_routine_runs WHERE status='running' AND trigger<>'manual'",
        )
        .get() as { active: number };
      // Oldest first. Within each round, resume after the last assistant served so a poll
      // with only one free slot doesn't always start with the same assistant.
      const due = this.db
        .prepare(`SELECT ${routineColumns},deferred_due_at AS deferred FROM native_routines r
        WHERE enabled=1 AND next_run_at<=? AND (? OR deferred_due_at IS NOT next_run_at) AND NOT EXISTS (
          SELECT 1 FROM native_routine_runs WHERE routine_id=r.id AND status='running'
        ) ORDER BY next_run_at,row_number() OVER (PARTITION BY next_run_at,bot_id ORDER BY id),
          bot_id <= (SELECT value FROM metadata WHERE key=?),bot_id`)
        .all(now, Number(active < maxScheduledRuns), LAST_SCHEDULED_BOT) as (RoutineRow & {
        deferred: number | null;
      })[];
      const claims: NativeRoutineClaim[] = [];
      const missed: NativeRoutineClaim[] = [];
      for (const { deferred, ...row } of due) {
        if (active + claims.length >= maxScheduledRuns && deferred === row.nextRunAt) continue;
        const routine = readRoutine(row);
        if (canRun && !canRun(routine)) continue;
        const dueAt = routine.nextRunAt!;
        const earliest = now - graceMs;
        const { kind, scheduleExpr, timezone } = routine;
        const next =
          kind === "once"
            ? null
            : nextRecurringRoutineTime(kind, scheduleExpr, timezone, now, dueAt);
        const scheduled =
          deferred === dueAt ||
          dueAt >= earliest ||
          (kind !== "once" &&
            nextRecurringRoutineTime(kind, scheduleExpr, timezone, earliest - 1, dueAt) <= now);
        // The first skipped occurrence that should have run. One quiet hours would have held, or
        // that an earlier run was still busy with, was never going to.
        const owed = scheduled ? undefined : this.firstOwed(routine, dueAt, earliest, isQuiet);
        // With nothing owed there is nothing to catch up either.
        if (!scheduled && (routine.missedPolicy === "skip" || owed === undefined)) {
          const settled = this.setSchedule(routine, next, now);
          if (owed !== undefined) missed.push(this.miss(settled, owed, now));
          else if (isQuiet(routine, dueAt)) this.holdForQuietHours(settled, dueAt, now);
          continue;
        }

        const nextRunAt = routine.tryOnce ? null : next;
        if (active + claims.length >= maxScheduledRuns) {
          if (isQuiet(routine, now)) {
            this.holdForQuietHours(this.setSchedule(routine, nextRunAt, now), now, now);
            continue;
          }
          // Keep the occurrence eligible past grace, including across a restart. A genuinely
          // missed occurrence was handled above. A catch-up stays eligible by its own policy.
          if (scheduled)
            this.db
              .prepare("UPDATE native_routines SET deferred_due_at=next_run_at WHERE id=?")
              .run(routine.id);
          continue;
        }
        const advanced = this.setSchedule(routine, nextRunAt, now);
        claims.push({
          ...this.claim(advanced, scheduled ? "scheduled" : "catchup", now),
          dueAt: owed ?? dueAt,
          ...(deferred === dueAt && { deferred: true }),
        });
      }
      const last = claims.at(-1);
      if (last)
        this.db
          .prepare(
            "INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(LAST_SCHEDULED_BOT, last.routine.botId);
      return { claims, missed };
    });
  }

  private firstOwed(
    routine: NativeRoutine,
    dueAt: number,
    before: number,
    isQuiet: QuietAt,
  ): number | undefined {
    const { id, kind, scheduleExpr, timezone } = routine;
    let at = dueAt;
    for (let checked = 0; at < before && checked < SKIPPED_CHECKED; checked++) {
      if (kind === "once") return isQuiet(routine, at) ? undefined : at;
      if (!isQuiet(routine, at) && !this.ranOver(id, at)) return at;
      // Quiet hours are set to the minute, so one quiet occurrence speaks for the rest of its
      // minute. A run that was still going says nothing of the ones after it finished.
      const covered = isQuiet(routine, at) ? at - (at % 60_000) + 59_999 : at;
      at = nextRecurringRoutineTime(kind, scheduleExpr, timezone, covered, dueAt);
    }
    // Too many to check: better to report one than to lose it.
    if (at < before) return at;
    return undefined;
  }

  /** Records an occurrence that quiet hours would have held had the server been up. No alert. */
  private holdForQuietHours(routine: NativeRoutine, dueAt: number, now: number): void {
    const { run } = this.claim(routine, "scheduled", dueAt);
    const reason = "Quiet hours prevented this run.";
    this.settleRow(run.id, "suppressed", now, null, null, false, reason);
  }

  /** An earlier run was still going when this occurrence came due, so it overlapped, not missed. */
  private ranOver(routineId: string, dueAt: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM native_routine_runs WHERE routine_id=?
           AND status IN ('completed','failed','suppressed','interrupted') AND started_at<=?
           AND CASE WHEN error=? THEN min(finished_at,started_at+?) ELSE finished_at END>=?
           AND NOT ${isMissed}`,
        )
        .get(routineId, dueAt, restartReason, CUT_OFF_COVERS_MS, dueAt) !== undefined
    );
  }

  /** Records, in the claim's transaction, an occurrence that did not run. */
  private miss(routine: NativeRoutine, dueAt: number, now: number): NativeRoutineClaim {
    const { run } = this.claim(routine, "scheduled", dueAt);
    const reason =
      routine.kind === "once"
        ? `${missedReason} Set a new time if you still need it.`
        : missedReason;
    const settled = this.settleRow(run.id, "suppressed", now, null, null, false, reason)!;
    return {
      routine: { ...routine, lastRunAt: dueAt, lastStatus: "missed" },
      run: this.markMissed(settled),
      dueAt,
    };
  }

  private markMissed(run: NativeRoutineRun): NativeRoutineRun {
    this.db.prepare("INSERT INTO native_missed_runs(run_id) VALUES(?)").run(run.id);
    this.markUnannounced(run.id);
    return { ...run, status: "missed" };
  }

  /** A claimed occurrence that came too late to run after all. */
  recordMissed(runId: string, now: number, reason: string): NativeRoutineRun | undefined {
    return this.database.transaction(() => {
      const run = this.settleRow(runId, "suppressed", now, null, null, false, reason);
      return run && this.markMissed(run);
    });
  }

  lastRunMissed(routine: Pick<NativeRoutine, "id" | "lastRunAt">): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM native_routine_runs WHERE routine_id=? AND started_at=? AND ${isMissed}`,
        )
        .get(routine.id, routine.lastRunAt) !== undefined
    );
  }

  queueRoomPosts(
    runId: string,
    roomIds: string[],
    post: RoutineRoomPost,
    now: number,
  ): RoutineRoomDelivery[] {
    if (!roomIds.length) return [];
    const insert = this.db.prepare(`INSERT INTO native_run_room_outbox
      (run_id, room_id, message_id, payload_json, retry_at, created_at) VALUES(?,?,?,?,?,?)`);
    const payload = JSON.stringify(post);
    return roomIds.map((roomId) => {
      const messageId = randomUUID();
      insert.run(runId, roomId, messageId, payload, now, now);
      return { runId, roomId, messageId, post, attempts: 0, createdAt: now };
    });
  }

  dueRoomPosts(now: number): RoutineRoomDelivery[] {
    const rows = this.db
      .prepare(`SELECT run_id AS runId,room_id AS roomId,message_id AS messageId,
        payload_json AS payload,attempts,created_at AS createdAt
      FROM native_run_room_outbox WHERE retry_at<=? ORDER BY retry_at,rowid LIMIT 10`)
      .all(now) as (Omit<RoutineRoomDelivery, "post"> & { payload: string })[];
    return rows.map(({ payload, ...row }) => ({
      ...row,
      post: JSON.parse(payload) as RoutineRoomPost,
    }));
  }

  deferRoomPost(delivery: RoutineRoomDelivery, retryAt: number): void {
    this.db
      .prepare("UPDATE native_run_room_outbox SET retry_at=? WHERE message_id=?")
      .run(retryAt, delivery.messageId);
  }

  settleRoomPost(
    delivery: RoutineRoomDelivery,
    now: number,
    failure?: { name: string; retry: boolean },
  ) {
    const { runId, roomId, messageId, attempts } = delivery;
    this.database.transaction(() => {
      if (failure) this.recordRoomFailure(runId, roomId, failure.name);
      else
        this.db
          .prepare("DELETE FROM native_run_room_failures WHERE run_id=? AND room_id=?")
          .run(runId, roomId);
      // Six retries, from half a minute to sixteen minutes apart. Keep the failed-room
      // diagnostic after giving up, but discard the copy of the message.
      if (failure?.retry && attempts < 6)
        this.db
          .prepare(
            "UPDATE native_run_room_outbox SET attempts=attempts+1,retry_at=? WHERE message_id=?",
          )
          .run(now + 30_000 * 2 ** attempts, messageId);
      else this.db.prepare("DELETE FROM native_run_room_outbox WHERE message_id=?").run(messageId);
    });
  }

  recordRoomFailure(runId: string, roomId: string, roomName: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO native_run_room_failures VALUES(?,?,?)")
      .run(runId, roomId, roomName);
  }

  roomFailures(runId: string): { id: string; name: string }[] {
    return this.db
      .prepare(
        "SELECT room_id AS id,room_name AS name FROM native_run_room_failures WHERE run_id=? ORDER BY rowid",
      )
      .all(runId) as { id: string; name: string }[];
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
      const ready =
        routine.kind === "once" || routine.tryOnce ? this.setSchedule(routine, null, now) : routine;
      const claim = this.claim(ready, "manual", now);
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

  private setSchedule(
    routine: NativeRoutine,
    nextRunAt: number | null,
    now: number,
  ): NativeRoutine {
    // Consuming a one-time schedule changes the editor's enabled switch. Advancing a
    // recurring schedule leaves the editor's settings intact.
    const enabled = nextRunAt !== null;
    const { revision } = this.db
      .prepare(
        `UPDATE native_routines SET revision=revision+?,deferred_due_at=NULL,enabled=?,next_run_at=?,updated_at=?
         WHERE id=? RETURNING revision`,
      )
      .get(Number(routine.enabled !== enabled), Number(enabled), nextRunAt, now, routine.id) as {
      revision: number;
    };
    return { ...routine, revision, enabled, nextRunAt, updatedAt: now };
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
  recoverInterruptedRuns(now = Date.now()): NativeRoutineClaim[] {
    return this.database.transaction(() => {
      const running = this.db
        .prepare(
          "SELECT id,routine_id AS routineId FROM native_routine_runs WHERE status='running'",
        )
        .all() as { id: string; routineId: string }[];
      this.db
        .prepare(`UPDATE native_trial_receipts SET status='failed',finished_at=?,
        message='Scheduler restarted during execution.' WHERE status='accepted'`)
        .run(now);
      return running.flatMap(({ id, routineId }) => {
        const run = this.settleRow(id, "interrupted", now, null, restartReason, false);
        const routine = this.get(routineId);
        return run && routine ? [{ routine, run }] : [];
      });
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
    status: Exclude<NativeRoutineStatus, "running" | "missed">,
    now: number,
    outputText: string | null,
    error: string | null,
    delivered: boolean,
    skipReason: string | null = null,
  ): NativeRoutineRun | undefined {
    return this.database.transaction(() =>
      this.settleRow(runId, status, now, outputText, error, delivered, skipReason),
    );
  }

  private markUnannounced(runId: string): void {
    this.db.prepare("INSERT OR IGNORE INTO native_unannounced_runs VALUES(?)").run(runId);
  }

  /** Runs that finished since `since` and whose alert still has to be saved. */
  unannounced(since: number): NativeRoutineClaim[] {
    const rows = this.db
      .prepare(
        `SELECT ${readColumns} FROM native_routine_runs
         WHERE finished_at>=? AND id IN (SELECT run_id FROM native_unannounced_runs)
         ORDER BY finished_at,id`,
      )
      .all(since) as RunRow[];
    return rows.flatMap((row) => {
      const run = readRun(row);
      const routine = this.get(run.routineId);
      return routine ? [{ routine, run }] : [];
    });
  }

  announced(runId: string): void {
    this.db.prepare("DELETE FROM native_unannounced_runs WHERE run_id=?").run(runId);
  }

  private settleRow(
    runId: string,
    status: Exclude<NativeRoutineStatus, "running" | "missed">,
    now: number,
    outputText: string | null,
    error: string | null,
    delivered: boolean,
    skipReason: string | null = null,
  ): NativeRoutineRun | undefined {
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
        .prepare("UPDATE native_trial_receipts SET status=?,finished_at=?,message=? WHERE run_id=?")
        .run(result, now, message, runId);
    }
    this.db
      .prepare("UPDATE native_routines SET last_status=?,updated_at=? WHERE id=?")
      .run(status, now, row.routineId);
    if (status === "failed" || status === "interrupted" || (status === "completed" && delivered))
      this.markUnannounced(runId);
    return readRun(row);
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
        `SELECT ${readColumns} FROM native_routine_runs WHERE id=? AND routine_id=? AND bot_id=?`,
      )
      .get(runId, routineId, botId) as RunRow | undefined;
    return row && readRun(row);
  }

  /** Records that a run's output may repeat its owner's mail or calendar. */
  markOwnerOnly(runId: string) {
    this.db.prepare("INSERT OR IGNORE INTO native_owner_only_runs(run_id) VALUES(?)").run(runId);
  }

  /** The latest output a later run may build on, and whether only the assistant's owner may read it. */
  contextOutput(
    botId: string,
    routineId: string,
  ): { text: string; ownerOnly: boolean } | undefined {
    // Empty and in-progress runs count toward the three-run lookback; ones that never ran do not.
    const rows = this.db
      .prepare(`SELECT output_text AS text,
          EXISTS(SELECT 1 FROM native_owner_only_runs o WHERE o.run_id=native_routine_runs.id) AS ownerOnly
        FROM native_routine_runs
        WHERE routine_id=? AND bot_id=? AND NOT ${isMissed} ORDER BY started_at DESC,rowid DESC LIMIT 3`)
      .all(routineId, botId) as { text: string | null; ownerOnly: number }[];
    const latest = rows.find((row) => row.text?.trim());
    return latest && { text: latest.text!, ownerOnly: latest.ownerOnly === 1 };
  }

  listRuns(routineId: string, sinceMs?: number, limit = 100): NativeRoutineRunSummary[] {
    const routine = this.db
      .prepare("SELECT bot_id AS botId FROM native_routines WHERE id=?")
      .get(routineId) as { botId: string } | undefined;
    if (!routine) return [];
    const sinceClause = sinceMs === undefined ? "" : " AND started_at>=?";
    const statement = this.db.prepare(`SELECT ${readListColumns} FROM native_routine_runs
      WHERE routine_id=?${sinceClause}
        AND (
          id IN (
            SELECT id FROM native_routine_runs
            WHERE routine_id=?${sinceClause}
            ORDER BY started_at DESC,rowid DESC LIMIT ?
          )
          OR id IN (
            SELECT json_extract(value,'$.resultId') FROM saved_items
            WHERE json_valid(value)
              AND json_extract(value,'$.kind')='routine'
              AND json_extract(value,'$.routineId')=?
              AND json_extract(value,'$.botId')=?
          )
        )
      ORDER BY started_at DESC,rowid DESC`);
    const rows =
      sinceMs === undefined
        ? statement.all(routineId, routineId, limit, routineId, routine.botId)
        : statement.all(routineId, sinceMs, routineId, sinceMs, limit, routineId, routine.botId);
    return (rows as RunSummaryRow[]).map(readRunSummary);
  }

  forgetBot(botId: string): void {
    this.database.transaction(() => {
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
