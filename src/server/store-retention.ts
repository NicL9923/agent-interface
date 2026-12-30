import type { AccountRepository } from "./store-accounts.js";
import { presenceTtl } from "./store-notifications.js";
import type { PersonalRepository } from "./store-personal.js";
import type { StoreDatabase } from "./store-database.js";
import type { CheckInRepository } from "./store-check-ins.js";
import type { QueueRepository } from "./store-queue.js";
import type { TranscriptRepository } from "./store-transcripts.js";
import type { MemorySkillsRepository } from "./store-memory.js";
import { isMissedRoutineRunSql, type NativeRoutineRepository } from "./store-native-routines.js";
import type { ConfirmationRepository } from "./store-confirmations.js";
import { forgetTurnUsage } from "./store-usage.js";
import { summaryCheckedKey } from "./store-sessions.js";

/** Removals that span every area: a deleted assistant's records, and rows past their retention. */
export class RetentionRepository {
  constructor(
    private readonly database: StoreDatabase,
    private readonly accounts: AccountRepository,
    private readonly personal: PersonalRepository,
    private readonly queue: QueueRepository,
    private readonly transcripts: TranscriptRepository,
    private readonly checkIns?: CheckInRepository,
    private readonly memory?: Pick<MemorySkillsRepository, "forgetBot">,
    private readonly nativeRoutines?: Pick<NativeRoutineRepository, "forgetBot">,
    private readonly confirmations?: Pick<ConfirmationRepository, "forgetBot">,
  ) {}
  private get db() {
    return this.database.db;
  }
  /** Removes what this app keeps about a deleted assistant, so a new one reusing its ID starts clean. */
  // Its news, runs and receipts go too: with no owner left on record, anything kept would
  // reach former participants and followers, or attribute a reused ID's messages.
  forgetBot(botId: string, options?: { deferNotify?: boolean }): (() => void) | undefined {
    let notifyConfirmations: (() => void) | undefined;
    this.database.transaction(() => {
      const owner = (
        this.db
          .prepare("SELECT owner_id AS ownerId FROM bot_presentation WHERE bot_id=? AND shared=0")
          .get(botId) as { ownerId: string | null } | undefined
      )?.ownerId;
      if (owner) {
        this.transcripts.keepPrivate(botId, owner);
        this.queue.keepPrivate(botId, owner);
      }
      this.transcripts.forgetBot(botId);
      this.memory?.forgetBot(botId);
      this.nativeRoutines?.forgetBot(botId);
      notifyConfirmations = this.confirmations?.forgetBot(botId, { deferNotify: true });
      // Secrets saved for this assistant alone; owner and household secrets serve others too.
      this.db.prepare("DELETE FROM bot_secrets WHERE scope_kind='bot' AND scope_id=?").run(botId);
      const ids = (sql: string) =>
        (this.db.prepare(sql).all(botId, botId) as { id: string | null }[]).flatMap((row) =>
          row.id ? [row.id] : [],
        );
      const runs = ids(
        "SELECT json_extract(value,'$.runId') AS id FROM notification_events WHERE json_extract(value,'$.botId')=? UNION SELECT json_extract(receipt,'$.runId') FROM submissions WHERE bot_id=?",
      );
      const outbox = "SELECT id FROM outbox WHERE json_extract(payload,'$.botId')=?";
      this.db
        .prepare(`DELETE FROM notification_delivery_tags WHERE outbox_id IN (${outbox})`)
        .run(botId);
      this.db.prepare(`DELETE FROM delivered WHERE outbox_id IN (${outbox})`).run(botId);
      this.db
        .prepare(`DELETE FROM notification_batch_items WHERE outbox_id IN (${outbox})`)
        .run(botId);
      this.db.prepare("DELETE FROM outbox WHERE json_extract(payload,'$.botId')=?").run(botId);
      this.db
        .prepare(
          "DELETE FROM notification_batches WHERE NOT EXISTS(SELECT 1 FROM notification_batch_items i WHERE i.batch_id=notification_batches.id)",
        )
        .run();
      this.db
        .prepare("DELETE FROM notification_events WHERE json_extract(value,'$.botId')=?")
        .run(botId);
      for (const run of runs) this.db.prepare("DELETE FROM participants WHERE run_id=?").run(run);
      // routine_recipients, the earlier record by routine ID alone, may still serve another assistant
      // holding the same ID until it is moved over, so only this assistant's own lists go.
      this.db.prepare("DELETE FROM routine_create_receipts WHERE bot_id=?").run(botId);
      this.db.prepare("DELETE FROM routine_profile_recipients WHERE bot_id=?").run(botId);
      this.db.prepare("DELETE FROM routine_recipient_sets WHERE bot_id=?").run(botId);
      this.db
        .prepare(
          "DELETE FROM native_task_requests WHERE task_id IN (SELECT id FROM native_tasks WHERE bot_id=?)",
        )
        .run(botId);
      for (const table of [
        "bot_presentation",
        "bot_voices",
        "bot_visibility_periods",
        "bot_names",
        "drafts",
        "draft_revisions",
        "read_positions",
        "chat_presence",
        "chat_reads",
        "card_state",
        "submissions",
        "approval_attribution",
        "approval_resolutions",
        "retry_claims",
        "routine_trials",
        "native_trial_receipts",
        "push_action_tokens",
        "native_tasks",
        "bot_harness_sessions",
        "bot_session_summaries",
        "bot_maintenance_cursors",
        "usage_cost_sessions",
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE bot_id=?`).run(botId);
      forgetTurnUsage(this.db, botId);
      this.db.prepare("DELETE FROM metadata WHERE key=?").run(summaryCheckedKey(botId));
      // A reminder belongs to the people it names, so it outlives the assistant that set it.
      this.db.prepare("UPDATE reminders SET bot_id=NULL WHERE bot_id=?").run(botId);
      // List items stay. Nulled so a later assistant reusing this ID is never credited with them.
      this.db
        .prepare("UPDATE household_list_items SET added_bot_id=NULL WHERE added_bot_id=?")
        .run(botId);
      this.db
        .prepare("UPDATE household_list_items SET checked_bot_id=NULL WHERE checked_bot_id=?")
        .run(botId);
      this.db
        .prepare("DELETE FROM bot_channels WHERE bot_id=? OR parent_bot_id=?")
        .run(botId, botId);
      this.db
        .prepare("DELETE FROM bot_channel_requests WHERE bot_id=? OR parent_bot_id=?")
        .run(botId, botId);
      this.db
        .prepare("UPDATE morning_brief_jobs SET removed_at=? WHERE bot_id=? AND removed_at IS NULL")
        .run(Date.now(), botId);
      // A new assistant reusing this ID must reject actions written against its predecessor.
      this.queue.forgetBot(botId);
      for (const job of this.checkIns?.current().filter((job) => job.botId === botId) ?? [])
        this.checkIns!.removed(botId, job.jobId);
      this.db.prepare("DELETE FROM saved_items WHERE json_extract(value,'$.botId')=?").run(botId);
      for (const user of this.accounts.users()) {
        const value = this.personal.preferences(user.id);
        const kept = (id: string) => id !== botId;
        const next = {
          ...value,
          favorites: value.favorites.filter(kept),
          followBots: value.followBots.filter(kept),
          sections: value.sections.map((section) => ({
            ...section,
            botIds: section.botIds.filter(kept),
          })),
          ...(value.hiddenRoutineRuns
            ? {
                hiddenRoutineRuns: value.hiddenRoutineRuns.filter((entry) => entry.botId !== botId),
              }
            : {}),
          // Its check-ins went with its profile, so it stops being anyone's main assistant.
          ...(value.mainBotId === botId
            ? {
                ...(value.checkIns ? { checkIns: { ...value.checkIns, enabled: false } } : {}),
                ...(value.morningBrief
                  ? { morningBrief: { ...value.morningBrief, enabled: false } }
                  : {}),
              }
            : {}),
        };
        if (value.mainBotId === botId) delete next.mainBotId;
        if (value.defaultBotId === botId) delete next.defaultBotId;
        if (JSON.stringify(next) !== JSON.stringify(value))
          this.personal.savePreferences(user.id, next);
      }
    });
    if (options?.deferNotify) return notifyConfirmations;
    notifyConfirmations?.();
    return undefined;
  }
  pruneRetention(now = Date.now()) {
    // Only rows whose event has aged out of notification_events, so enqueueKnownEvents cannot re-create them.
    const stale =
      "SELECT id FROM outbox WHERE state<>'pending' AND created_at<? AND NOT EXISTS(SELECT 1 FROM notification_events e WHERE e.id=outbox.event_id)";
    const cutoff = now - 30 * 86400000;
    const historyCutoff = now - 90 * 86400000;
    const usageCutoff = now - 180 * 86400000;
    return this.database.transaction(() => {
      const sessions = this.db.prepare("DELETE FROM sessions WHERE expires<=?").run(now).changes;
      this.accounts.pruneNativeAuth(now);
      this.db.prepare("DELETE FROM chat_presence WHERE updated_at<?").run(now - presenceTtl);
      // A row holds its device while its session lives; one whose session ended holds nothing.
      this.db
        .prepare(`DELETE FROM device_activity WHERE NOT EXISTS(SELECT 1 FROM sessions s WHERE s.hash=device_activity.session_hash AND s.expires>?)
        AND NOT EXISTS(SELECT 1 FROM native_sessions n WHERE n.hash=device_activity.session_hash AND n.expires>?)`)
        .run(now, now);
      this.db
        .prepare(
          "DELETE FROM push_subscription_devices WHERE NOT EXISTS(SELECT 1 FROM subscriptions s WHERE s.endpoint=push_subscription_devices.endpoint)",
        )
        .run();
      // Sign-ins that expired leave their names and push claims behind.
      this.db
        .prepare(`DELETE FROM session_details WHERE NOT EXISTS(SELECT 1 FROM sessions s WHERE s.hash=session_details.hash)
        AND NOT EXISTS(SELECT 1 FROM native_sessions n WHERE n.hash=session_details.hash)`)
        .run();
      this.db
        .prepare(
          "DELETE FROM web_push_sessions WHERE NOT EXISTS(SELECT 1 FROM subscriptions s WHERE s.endpoint=web_push_sessions.endpoint)",
        )
        .run();
      this.db.prepare("DELETE FROM push_action_tokens WHERE expires<=?").run(now);
      // Pending decisions look back a day.
      this.db
        .prepare("DELETE FROM approval_resolutions WHERE resolved_at<?")
        .run(now - 2 * 86400000);
      // Aged-out events leave here instead of inside the 5-second outbox replay loop.
      this.db.prepare("DELETE FROM notification_events WHERE created_at<?").run(cutoff);
      // Settled historical records age out after 90 days so long-lived installations stay bounded.
      this.db
        .prepare(
          "DELETE FROM submissions WHERE created_at<? AND json_extract(receipt,'$.status')<>'uncertain'",
        )
        .run(historyCutoff);
      this.db.prepare("DELETE FROM approval_attribution WHERE created_at<?").run(historyCutoff);
      this.db.prepare("DELETE FROM retry_claims WHERE created_at<?").run(historyCutoff);
      this.db.prepare("DELETE FROM group_senders WHERE created_at<?").run(historyCutoff);
      // Keep the 3 newest non-missed runs per routine for contextOutput plus any run referenced by saved_items.
      // Materialize valid, complete saved routine keys once instead of scanning saved_items per old run.
      this.db
        .prepare(
          `DELETE FROM native_routine_runs
           WHERE status<>'running' AND started_at<?
             AND id NOT IN (
               SELECT keep.id FROM native_routine_runs keep
               WHERE keep.routine_id=native_routine_runs.routine_id
                 AND NOT ${isMissedRoutineRunSql("keep")}
               ORDER BY keep.started_at DESC, keep.rowid DESC
               LIMIT 3
             )
             AND (bot_id, routine_id, id) NOT IN (
               SELECT
                 json_extract(s.value,'$.botId'),
                 json_extract(s.value,'$.routineId'),
                 json_extract(s.value,'$.resultId')
               FROM saved_items s
               WHERE json_valid(s.value)
                 AND json_extract(s.value,'$.kind')='routine'
                 AND json_extract(s.value,'$.botId') IS NOT NULL
                 AND json_extract(s.value,'$.routineId') IS NOT NULL
                 AND json_extract(s.value,'$.resultId') IS NOT NULL
             )`,
        )
        .run(historyCutoff);
      // Keep the newest completed/interrupted row per bot so latestSettlement remains accurate.
      this.db
        .prepare(
          `DELETE FROM bot_queue
           WHERE status IN ('completed','interrupted','cancelled') AND settled_at<?
             AND id NOT IN (
               SELECT keep.id FROM bot_queue keep
               WHERE keep.bot_id=bot_queue.bot_id AND keep.status IN ('completed','interrupted')
               ORDER BY keep.settled_at DESC, keep.rowid DESC
               LIMIT 1
             )`,
        )
        .run(historyCutoff);
      // Keep routine creation and trial receipts across history pruning
      // so a stale retry cannot create a second routine or repeat a manual run.
      this.db
        .prepare("DELETE FROM action_confirmations WHERE status<>'pending' AND decided_at<?")
        .run(historyCutoff);
      this.db.prepare("DELETE FROM turn_usage WHERE recorded_at<?").run(usageCutoff);
      // Finished, cancelled and long-fired reminders age out. Upcoming ones stay, however old.
      this.db
        .prepare(
          "DELETE FROM reminders WHERE updated_at<? AND (done_at IS NOT NULL OR cancelled_at IS NOT NULL OR fired_at<?)",
        )
        .run(historyCutoff, historyCutoff);
      // Long-checked and long-removed list items and deleted lists age out. Unchecked items stay.
      this.db
        .prepare("DELETE FROM household_list_items WHERE removed_at<? OR checked_at<?")
        .run(historyCutoff, historyCutoff);
      this.db.prepare("DELETE FROM household_lists WHERE deleted_at<?").run(historyCutoff);
      this.db.prepare("DELETE FROM usage_cost_sessions WHERE updated_at<?").run(usageCutoff);
      // A send's idempotency record keeps its message ID; once that message has aged out or was
      // deleted, a retry of the same request could not be matched to it anyway.
      this.db
        .prepare(
          `DELETE FROM metadata WHERE key LIKE 'group\\_send:%' ESCAPE '\\'
           AND NOT EXISTS(SELECT 1 FROM native_group_messages m WHERE m.id=metadata.value AND m.created_at>=?)`,
        )
        .run(historyCutoff);
      // Each list is built once, not once per participant. A single NULL in it would make NOT IN
      // remove nothing, so both sides leave out rows without a run.
      this.db
        .prepare(
          `DELETE FROM participants WHERE run_id NOT IN (
             SELECT json_extract(receipt,'$.runId') FROM submissions
             WHERE json_extract(receipt,'$.runId') IS NOT NULL
             UNION
             SELECT json_extract(value,'$.runId') FROM notification_events
             WHERE json_extract(value,'$.runId') IS NOT NULL
           )`,
        )
        .run();
      this.db.prepare(`DELETE FROM delivered WHERE outbox_id IN (${stale})`).run(cutoff);
      this.db
        .prepare(`DELETE FROM notification_delivery_tags WHERE outbox_id IN (${stale})`)
        .run(cutoff);
      this.db
        .prepare(`DELETE FROM notification_batch_items WHERE outbox_id IN (${stale})`)
        .run(cutoff);
      const notifications = this.db
        .prepare(`DELETE FROM outbox WHERE id IN (${stale})`)
        .run(cutoff).changes;
      this.db
        .prepare(
          "DELETE FROM notification_batches WHERE NOT EXISTS(SELECT 1 FROM notification_batch_items i WHERE i.batch_id=notification_batches.id)",
        )
        .run();
      return { sessions: Number(sessions), notifications: Number(notifications) };
    });
  }
}
