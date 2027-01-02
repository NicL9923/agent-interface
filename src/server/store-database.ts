import { DatabaseSync, type StatementSync } from "node:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { installRoutineSearch } from "./store-search.js";
import {
  dropLegacyTranscriptFtsIfReady,
  fileNames,
  transcriptSearchSchema,
} from "./transcript-search.js";

// Each entry upgrades the database by one PRAGMA user_version. Keep them additive so the
// previous release still runs if a deploy rolls back without restoring the database:
// new tables, indexes, or defaulted columns on tables that are only written with named
// columns. Older releases insert positionally into every other table.
const migrations: ((db: DatabaseSync) => void)[] = [
  // 1: the unversioned schema that existing installations already have.
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT UNIQUE NOT NULL,name TEXT NOT NULL,picture TEXT);
      CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),csrf TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_sessions(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_flows(hash TEXT PRIMARY KEY,state TEXT NOT NULL,challenge TEXT NOT NULL,nonce TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_codes(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),state TEXT NOT NULL,challenge TEXT NOT NULL,expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS native_devices(device_id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),session_hash TEXT NOT NULL REFERENCES native_sessions(hash) ON DELETE CASCADE,token TEXT NOT NULL,environment TEXT NOT NULL,UNIQUE(token,environment));
      CREATE TABLE IF NOT EXISTS routine_trials(request_id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),routine_id TEXT NOT NULL,bot_id TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'uncertain');
      CREATE TABLE IF NOT EXISTS today_seen(user_id TEXT PRIMARY KEY REFERENCES users(id),seen_at TEXT NOT NULL,event_frontier INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS card_state(user_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT NOT NULL,message_id TEXT NOT NULL,card_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(user_id,bot_id,message_id,card_id));
      CREATE TABLE IF NOT EXISTS saved_items(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),pointer_key TEXT NOT NULL,value TEXT NOT NULL,UNIQUE(user_id,pointer_key));
      CREATE TABLE IF NOT EXISTS notification_batches(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),payload TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS notification_batch_items(outbox_id TEXT PRIMARY KEY REFERENCES outbox(id),batch_id TEXT NOT NULL REFERENCES notification_batches(id));
      CREATE TABLE IF NOT EXISTS preferences(user_id TEXT PRIMARY KEY REFERENCES users(id),value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS drafts(user_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(user_id,bot_id));
      CREATE TABLE IF NOT EXISTS read_positions(user_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(user_id,bot_id));
      CREATE TABLE IF NOT EXISTS bot_presentation(bot_id TEXT PRIMARY KEY,owner_id TEXT,shared INTEGER NOT NULL DEFAULT 1,avatar TEXT);
      CREATE TABLE IF NOT EXISTS submissions(request_id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,sender_id TEXT NOT NULL REFERENCES users(id),payload TEXT NOT NULL,receipt TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS participants(run_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(run_id,user_id));
      CREATE TABLE IF NOT EXISTS approval_attribution(approval_id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),decision TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS routine_recipients(routine_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(routine_id,user_id));
      CREATE TABLE IF NOT EXISTS subscriptions(endpoint TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,event_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),payload TEXT NOT NULL,state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt INTEGER NOT NULL DEFAULT 0,UNIQUE(event_id,user_id));
      CREATE TABLE IF NOT EXISTS delivered(outbox_id TEXT NOT NULL REFERENCES outbox(id),endpoint TEXT NOT NULL,PRIMARY KEY(outbox_id,endpoint));
      CREATE TABLE IF NOT EXISTS notification_events(id TEXT PRIMARY KEY,value TEXT NOT NULL,created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS notification_ingestion(id INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT UNIQUE NOT NULL REFERENCES notification_events(id) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    `);
    addColumn(db, "routine_trials", "status", "TEXT NOT NULL DEFAULT 'uncertain'");
    addColumn(db, "today_seen", "event_frontier", "INTEGER NOT NULL DEFAULT 0");
  },
  // 2: recent sign-in confirmation, delivery diagnostics and indexes for polling paths.
  (db) => {
    db.exec(`
      CREATE TABLE session_confirmations(session_hash TEXT PRIMARY KEY REFERENCES sessions(hash) ON DELETE CASCADE,confirmed_at INTEGER NOT NULL);
      ALTER TABLE outbox ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE outbox ADD COLUMN last_error TEXT;
      UPDATE outbox SET created_at=COALESCE(CAST(json_extract(payload,'$.queuedAt') AS INTEGER),CAST(strftime('%s','now') AS INTEGER)*1000);
      CREATE INDEX submissions_message ON submissions(bot_id,json_extract(receipt,'$.messageId'));
      CREATE INDEX submissions_status ON submissions(json_extract(receipt,'$.status'));
      CREATE INDEX outbox_ready ON outbox(state,next_attempt);
      CREATE INDEX notification_events_created ON notification_events(created_at);
      CREATE INDEX notification_batch_items_batch ON notification_batch_items(batch_id);
    `);
  },
];
// Tables the previous release ignores. They are created on every start without raising
// user_version, because the previous release refuses a newer schema and must still open this
// database after a rollback. Rows it never writes here read as defaults.
const additions = `
  -- Who could see each assistant over time, so news stays with whoever could see it then.
  -- owner_id is null while it was visible to everyone. Periods are recorded on the first change.
  CREATE TABLE IF NOT EXISTS bot_visibility_periods(bot_id TEXT NOT NULL,started_at INTEGER NOT NULL,owner_id TEXT,PRIMARY KEY(bot_id,started_at));
  -- Every name each assistant has had, so a renamed private one stays hidden in old agent messages.
  CREATE TABLE IF NOT EXISTS bot_names(bot_id TEXT NOT NULL,name TEXT NOT NULL,PRIMARY KEY(bot_id,name));
  -- One aggregate Live Activity push token per native installation, removed with its session.
  CREATE TABLE IF NOT EXISTS live_activities(device_id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),session_hash TEXT NOT NULL REFERENCES native_sessions(hash) ON DELETE CASCADE,token TEXT NOT NULL,environment TEXT NOT NULL,armed TEXT NOT NULL,armed_at INTEGER NOT NULL,last_state TEXT,sent_state TEXT,sent_at INTEGER NOT NULL DEFAULT 0,failures INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,UNIQUE(token,environment));
  -- One push-to-start token per native installation and account, removed with its session.
  -- started holds the assistants an activity on that device already covered, so a dismissed
  -- activity does not come back for the same work; dismissed means the app dismissed one before the
  -- worker recorded what it covered; local_at is the app's own start after a send.
  CREATE TABLE IF NOT EXISTS live_activity_starts(device_id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),session_hash TEXT NOT NULL REFERENCES native_sessions(hash) ON DELETE CASCADE,token TEXT NOT NULL,environment TEXT NOT NULL,scope TEXT NOT NULL,started TEXT NOT NULL DEFAULT '[]',dismissed INTEGER NOT NULL DEFAULT 0,local_at INTEGER NOT NULL DEFAULT 0,failures INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,UNIQUE(token,environment));
  -- Which chat each signed-in client is reading now, refreshed by heartbeats, and when each
  -- person last read each chat. Notifications skip what was already seen.
  CREATE TABLE IF NOT EXISTS chat_presence(user_id TEXT NOT NULL REFERENCES users(id),client_id TEXT NOT NULL,bot_id TEXT NOT NULL,updated_at INTEGER NOT NULL,PRIMARY KEY(user_id,client_id));
  CREATE TABLE IF NOT EXISTS chat_reads(user_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT NOT NULL,read_at INTEGER NOT NULL,client_id TEXT NOT NULL,PRIMARY KEY(user_id,bot_id));
  -- When each native session's person last signed in with Google, which caps its renewals. A
  -- session without a row here, from before renewal, started a session lifetime before it expires.
  CREATE TABLE IF NOT EXISTS native_session_starts(hash TEXT PRIMARY KEY REFERENCES native_sessions(hash) ON DELETE CASCADE,signed_in_at INTEGER NOT NULL);
  -- When each native session's person last proved who they are, for the terminal's step-up, and
  -- when the person behind each unexchanged native code did. Signing in counts; a row is missing
  -- when the sign-in carried no proof time.
  CREATE TABLE IF NOT EXISTS native_session_confirmations(hash TEXT PRIMARY KEY REFERENCES native_sessions(hash) ON DELETE CASCADE,confirmed_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS native_code_confirmations(hash TEXT PRIMARY KEY REFERENCES native_codes(hash) ON DELETE CASCADE,confirmed_at INTEGER NOT NULL);
  -- What each sign-in, web or native, is called in its person's list, and when it was last used.
  CREATE TABLE IF NOT EXISTS session_details(hash TEXT PRIMARY KEY,name TEXT,used_at INTEGER NOT NULL);
  -- Which web session last registered or checked each Web Push subscription, so that signing that
  -- session out from elsewhere also stops its notifications.
  CREATE TABLE IF NOT EXISTS web_push_sessions(endpoint TEXT PRIMARY KEY,session_hash TEXT NOT NULL);
  -- Which Unix account holds a CLI sign-in, for sign-ins made while assistants run as their own
  -- accounts. The token stays in that account; this is only where to run the CLI.
  CREATE TABLE IF NOT EXISTS credential_logins(credential_id TEXT PRIMARY KEY,os_user TEXT NOT NULL);
  -- A confirmed sign-out someone was told about. The row goes when the account works again, so each
  -- incident alerts once, whatever its saved state did in between.
  CREATE TABLE IF NOT EXISTS credential_incidents(credential_id TEXT PRIMARY KEY,since INTEGER NOT NULL);
  -- Which household member sent each group chat message through this app, by group event ID.
  CREATE TABLE IF NOT EXISTS group_senders(room_id TEXT NOT NULL,event_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),created_at INTEGER NOT NULL,PRIMARY KEY(room_id,event_id));
  -- Single-use web push notification actions, by token hash, each bound to one person, approval and decision.
  CREATE TABLE IF NOT EXISTS push_action_tokens(hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT NOT NULL,approval_id TEXT NOT NULL,decision TEXT NOT NULL,expires INTEGER NOT NULL);
  -- Approvals open requests no longer held when this server read them, resolved outside the app.
  CREATE TABLE IF NOT EXISTS approval_resolutions(approval_id TEXT PRIMARY KEY,bot_id TEXT NOT NULL,resolved_at INTEGER NOT NULL);
  -- Each run's finishes, failures and interruptions by ingestion order, which settle that run's approvals.
  CREATE TABLE IF NOT EXISTS run_settlements(bot_id TEXT NOT NULL,run_id TEXT NOT NULL,ingestion_id INTEGER NOT NULL REFERENCES notification_ingestion(id) ON DELETE CASCADE,PRIMARY KEY(bot_id,run_id,ingestion_id));
  CREATE INDEX IF NOT EXISTS run_settlements_ingestion ON run_settlements(ingestion_id);
  -- The first request that retried each failed turn, by assistant, retried message and failed run
  -- ('' without one). Every later retry of that turn follows this request instead of running again.
  CREATE TABLE IF NOT EXISTS retry_claims(bot_id TEXT NOT NULL,retry_of TEXT NOT NULL,run_id TEXT NOT NULL,request_id TEXT NOT NULL,created_at INTEGER NOT NULL,PRIMARY KEY(bot_id,retry_of,run_id));
  -- Who receives each routine's results, by assistant and routine ID: two assistants may hold
  -- jobs with the same ID. A set row means that routine has its own list, even an empty one; an adopted row
  -- means routine_recipients, the earlier record by routine ID alone, was moved over for that ID, once:
  -- edits the previous release makes to it after a rollback are not moved again when rolling forward.
  CREATE TABLE IF NOT EXISTS routine_profile_recipients(bot_id TEXT NOT NULL,routine_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(bot_id,routine_id,user_id));
  CREATE TABLE IF NOT EXISTS routine_recipient_sets(bot_id TEXT NOT NULL,routine_id TEXT NOT NULL,PRIMARY KEY(bot_id,routine_id));
  CREATE TABLE IF NOT EXISTS routine_recipients_adopted(routine_id TEXT PRIMARY KEY);
  -- Idempotency receipts for routine creation, scoped to creator and canonical payload hash.
  -- Written in the same SQLite transaction as the native routine and its recipients.
  CREATE TABLE IF NOT EXISTS routine_create_receipts(request_id TEXT PRIMARY KEY NOT NULL,creator_id TEXT NOT NULL,bot_id TEXT NOT NULL,routine_id TEXT NOT NULL,payload_hash TEXT NOT NULL,created_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS notification_retries(
    outbox_id TEXT NOT NULL REFERENCES outbox(id) ON DELETE CASCADE, endpoint TEXT NOT NULL,
    attempts INTEGER NOT NULL, retry_at INTEGER NOT NULL, PRIMARY KEY(outbox_id,endpoint)
  );
  -- The notification tag actually sent to each endpoint, so digest clears match what iOS displayed.
  CREATE TABLE IF NOT EXISTS notification_delivery_tags(outbox_id TEXT NOT NULL,endpoint TEXT NOT NULL,tag TEXT NOT NULL,PRIMARY KEY(outbox_id,endpoint));
  -- Each assistant's live Talk voice.
  CREATE TABLE IF NOT EXISTS bot_voices(bot_id TEXT PRIMARY KEY,voice TEXT NOT NULL);
  -- BEGIN device activity (notify only the device in use)
  -- Each installation a person is using now, by its stable device ID: a browser profile or an iOS
  -- install. beat_at is the last heartbeat; used_at is the last input it reported. A row counts
  -- only while the session that wrote it is still signed in, so signing out ends it.
  CREATE TABLE IF NOT EXISTS device_activity(device_id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),session_hash TEXT NOT NULL,platform TEXT NOT NULL,beat_at INTEGER NOT NULL,used_at INTEGER NOT NULL);
  -- Which installation registered each Web Push subscription. A subscription without a row here
  -- came from a client that sends no device ID and is never on an active device.
  CREATE TABLE IF NOT EXISTS push_subscription_devices(endpoint TEXT PRIMARY KEY,device_id TEXT NOT NULL);
  -- END device activity
  -- Each member's managed check-in routine, by assistant and routine ID. removed_at is set once the
  -- job is gone; the row stays so a run that settles later is still known as a check-in.
  CREATE TABLE IF NOT EXISTS check_in_jobs(bot_id TEXT NOT NULL,job_id TEXT NOT NULL,user_id TEXT NOT NULL REFERENCES users(id),created_at INTEGER NOT NULL,removed_at INTEGER,PRIMARY KEY(bot_id,job_id));
  -- Draft revisions: a draft without a row here is at revision 0.
  CREATE TABLE IF NOT EXISTS draft_revisions(user_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT NOT NULL,revision INTEGER NOT NULL,reason TEXT NOT NULL,sent_revision INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(user_id,bot_id));
  -- Macs linked with WildBots for Mac. The credential is stored as its SHA-256 only. A revoked Mac
  -- keeps its row with revoked_at set, so its ID and credential can never be used again.
  CREATE TABLE IF NOT EXISTS mac_devices(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),name TEXT NOT NULL,model TEXT,os_version TEXT,app_version TEXT,credential_hash TEXT NOT NULL,created_at INTEGER NOT NULL,last_seen_at INTEGER,revoked_at INTEGER);
  -- BEGIN managed_bots
  CREATE TABLE IF NOT EXISTS bot_credentials(
    id TEXT PRIMARY KEY NOT NULL,
    label TEXT NOT NULL,
    vendor TEXT NOT NULL,
    kind TEXT NOT NULL,
    owner_id TEXT,
    allowed_harnesses TEXT NOT NULL,
    env_var TEXT,
    os_user TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS household_routing(id INTEGER PRIMARY KEY CHECK(id=1), fallbacks TEXT, images TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS managed_bots(
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL,
    instructions TEXT NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    reasoning TEXT NOT NULL,
    speed TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    owner_os_user TEXT NOT NULL,
    shared INTEGER NOT NULL CHECK(shared IN (0,1)),
    credential_id TEXT REFERENCES bot_credentials(id) ON DELETE SET NULL,
    enabled_tools TEXT NOT NULL,
    enabled_skills TEXT NOT NULL,
    enabled_mcp_servers TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER,
    CHECK(archived_at IS NOT NULL OR credential_id IS NOT NULL)
  );
  CREATE INDEX IF NOT EXISTS managed_bots_credential ON managed_bots(credential_id,archived_at);
  CREATE INDEX IF NOT EXISTS managed_bots_created ON managed_bots(created_at,id);
  CREATE INDEX IF NOT EXISTS bot_credentials_created ON bot_credentials(created_at,id);
  -- END managed_bots
  -- Durable reservations for assistants whose DB rows were deleted atomically while filesystem cleanup finishes.
  CREATE TABLE IF NOT EXISTS bot_deletions(
    id TEXT PRIMARY KEY NOT NULL,
    generation TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    files_cleaned_at INTEGER
  );
  -- Plain B-tree indexes for hot polling, pruning, and lookup paths. Rollback-safe: SQLite maintains
  -- non-unique indexes automatically across releases without raising user_version.
  CREATE INDEX IF NOT EXISTS chat_presence_user_bot ON chat_presence(user_id,bot_id,updated_at);
  CREATE INDEX IF NOT EXISTS chat_presence_updated ON chat_presence(updated_at);
  CREATE INDEX IF NOT EXISTS device_activity_user ON device_activity(user_id,beat_at,used_at);
  CREATE INDEX IF NOT EXISTS device_activity_session ON device_activity(session_hash);
  CREATE INDEX IF NOT EXISTS mac_devices_user ON mac_devices(user_id,revoked_at);
  CREATE INDEX IF NOT EXISTS push_action_tokens_expires ON push_action_tokens(expires);
  CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires);
  CREATE INDEX IF NOT EXISTS native_sessions_expires ON native_sessions(expires);
  CREATE INDEX IF NOT EXISTS native_flows_expires ON native_flows(expires);
  CREATE INDEX IF NOT EXISTS native_codes_expires ON native_codes(expires);
  CREATE INDEX IF NOT EXISTS group_senders_created ON group_senders(created_at);
  CREATE INDEX IF NOT EXISTS approval_attribution_created ON approval_attribution(created_at);
  CREATE INDEX IF NOT EXISTS retry_claims_created ON retry_claims(created_at);
  CREATE INDEX IF NOT EXISTS submissions_created ON submissions(created_at);
  CREATE INDEX IF NOT EXISTS outbox_created ON outbox(created_at);
  -- BEGIN bot_secrets
  CREATE TABLE IF NOT EXISTS bot_secrets(
    id TEXT PRIMARY KEY NOT NULL,
    scope_kind TEXT NOT NULL CHECK(scope_kind IN ('bot','owner','household')),
    scope_id TEXT NOT NULL,
    name TEXT NOT NULL,
    ciphertext BLOB NOT NULL,
    iv BLOB NOT NULL,
    tag BLOB NOT NULL,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(scope_kind,scope_id,name)
  );
  -- END bot_secrets
  -- BEGIN bot_queue
  CREATE TABLE IF NOT EXISTS bot_queue(
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    request_id TEXT NOT NULL UNIQUE,
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    text TEXT NOT NULL,
    files TEXT NOT NULL,
    position INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued','running','completed','interrupted','cancelled')),
    priority INTEGER NOT NULL CHECK(priority IN (0,1)),
    conversation_version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    run_id TEXT,
    claimed_at INTEGER,
    settled_at INTEGER,
    error TEXT
  );
  CREATE INDEX IF NOT EXISTS bot_queue_order ON bot_queue(bot_id,status,position);
  CREATE INDEX IF NOT EXISTS bot_queue_settled ON bot_queue(bot_id, status, settled_at desc);
  CREATE INDEX IF NOT EXISTS bot_queue_settled_order ON bot_queue(bot_id,settled_at);
  CREATE INDEX IF NOT EXISTS bot_queue_settled_at ON bot_queue(settled_at) WHERE status IN ('completed','interrupted','cancelled');
  CREATE TABLE IF NOT EXISTS bot_conversation_versions(bot_id TEXT PRIMARY KEY NOT NULL,version INTEGER NOT NULL);
  -- END bot_queue
  -- BEGIN transcripts
  CREATE TABLE IF NOT EXISTS transcript_messages(
    row_id INTEGER PRIMARY KEY,
    bot_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    message_id TEXT NOT NULL,
    run_id TEXT,
    role TEXT NOT NULL CHECK(role IN ('user','assistant','tool','system')),
    text TEXT NOT NULL,
    reasoning TEXT,
    tool_name TEXT,
    tool_call_json TEXT,
    files_json TEXT,
    sender_id TEXT,
    sender_name TEXT,
    origin_json TEXT,
    steered INTEGER,
    interim INTEGER,
    created_at TEXT,
    updated_at INTEGER NOT NULL,
    source_runtime TEXT NOT NULL,
    source_row_id TEXT,
    UNIQUE(bot_id,message_id),
    -- SQLite scans the bot's seq range backward for newest-first reads.
    UNIQUE(bot_id,seq)
  );
  CREATE INDEX IF NOT EXISTS transcript_files ON transcript_messages(bot_id,seq)
    WHERE files_json IS NOT NULL;
  CREATE INDEX IF NOT EXISTS transcript_run ON transcript_messages(bot_id,run_id);
  CREATE INDEX IF NOT EXISTS transcript_assistant_updated ON transcript_messages(bot_id,updated_at)
    WHERE role='assistant' AND interim IS NOT 1;
  CREATE TABLE IF NOT EXISTS transcript_sync(
    bot_id TEXT PRIMARY KEY,
    source_runtime TEXT NOT NULL,
    canonical_source TEXT NOT NULL DEFAULT 'local' CHECK(canonical_source IN ('local')),
    last_synced_at INTEGER,
    last_message_id TEXT,
    message_count INTEGER NOT NULL DEFAULT 0,
    last_allocated_seq INTEGER NOT NULL DEFAULT 0,
    -- Unused legacy columns kept with defaults so rolling back to the previous release still reads transcript_sync.
    shadow_mismatch_count INTEGER NOT NULL DEFAULT 0,
    last_mismatch_at INTEGER
  );
  -- END transcripts
  -- Today keeps pointers only. Replacing or deleting a transcript row removes its index entries.
  CREATE TABLE IF NOT EXISTS today_cards(
    bot_id TEXT NOT NULL, seq INTEGER NOT NULL, position INTEGER NOT NULL,
    message_id TEXT NOT NULL, card_id TEXT NOT NULL, draft TEXT, revises TEXT,
    PRIMARY KEY(bot_id,seq,position),
    FOREIGN KEY(bot_id,seq) REFERENCES transcript_messages(bot_id,seq) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS today_cards_lineage ON today_cards(bot_id,draft,seq,position);
  CREATE INDEX IF NOT EXISTS today_cards_revises ON today_cards(bot_id,revises,seq,position);
  CREATE TABLE IF NOT EXISTS today_briefs(
    bot_id TEXT NOT NULL, seq INTEGER NOT NULL, created_ms INTEGER NOT NULL, routine_id TEXT,
    PRIMARY KEY(bot_id,seq),
    FOREIGN KEY(bot_id,seq) REFERENCES transcript_messages(bot_id,seq) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS today_briefs_time ON today_briefs(bot_id,created_ms);
  CREATE TABLE IF NOT EXISTS today_reviewed(
    bot_id TEXT NOT NULL, message_id TEXT NOT NULL, card_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    PRIMARY KEY(bot_id,message_id,card_id,user_id)
  );
  -- Both the current and previous server write transcript_messages. Keep changes in the
  -- same transaction, even if the old server writes during a rollback.
  CREATE TABLE IF NOT EXISTS today_pending(
    bot_id TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY(bot_id,seq),
    FOREIGN KEY(bot_id,seq) REFERENCES transcript_messages(bot_id,seq) ON DELETE CASCADE
  );
  CREATE TRIGGER IF NOT EXISTS today_insert AFTER INSERT ON transcript_messages
    WHEN new.role='assistant' AND new.interim IS NOT 1 AND
      (new.origin_json IS NOT NULL OR instr(new.text,'agent-ui') OR instr(new.text,'[Cron delivery:'))
    BEGIN
      INSERT INTO today_pending VALUES(new.bot_id,new.seq) ON CONFLICT DO NOTHING;
    END;
  CREATE TRIGGER IF NOT EXISTS today_update AFTER UPDATE OF role,text,interim,created_at,origin_json,tool_name,tool_call_json ON transcript_messages
    WHEN old.role='assistant' OR new.role='assistant'
    BEGIN
      DELETE FROM today_cards WHERE bot_id=old.bot_id AND seq=old.seq;
      DELETE FROM today_briefs WHERE bot_id=old.bot_id AND seq=old.seq;
      INSERT INTO today_pending VALUES(new.bot_id,new.seq) ON CONFLICT DO NOTHING;
    END;
  -- A one-time high-water mark per existing chat.
  CREATE TABLE IF NOT EXISTS today_backfill AS
    SELECT bot_id,last_allocated_seq AS through_seq FROM transcript_sync WHERE last_allocated_seq>0;
  CREATE INDEX IF NOT EXISTS today_backfill_bot ON today_backfill(bot_id);
  -- BEGIN native_groups
  -- Group chats among native assistants that WildBots runs directly. Member IDs are
  -- a JSON array of managed bot IDs; a message's round is the bot turn that wrote it (0 for people).
  CREATE TABLE IF NOT EXISTS native_group_rooms(
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    lead_bot_id TEXT NOT NULL,
    member_bot_ids_json TEXT NOT NULL,
    max_rounds INTEGER NOT NULL DEFAULT 4,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    archived_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS native_group_messages(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    room_id TEXT NOT NULL REFERENCES native_group_rooms(id),
    thread_id TEXT,
    sender_kind TEXT NOT NULL CHECK(sender_kind IN ('human','bot','system')),
    sender_id TEXT NOT NULL,
    sender_name TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL DEFAULT '[]',
    round INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS native_group_rooms_created ON native_group_rooms(archived_at,created_at);
  CREATE INDEX IF NOT EXISTS native_group_messages_room ON native_group_messages(room_id,thread_id,seq);
  CREATE INDEX IF NOT EXISTS native_group_messages_room_seq ON native_group_messages(room_id,seq);
  -- END native_groups
  -- BEGIN native_routines
  CREATE TABLE IF NOT EXISTS native_routines(
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('cron','once','interval','heartbeat')),
    schedule_expr TEXT NOT NULL,
    timezone TEXT NOT NULL,
    prompt TEXT NOT NULL,
    script_command TEXT,
    model_override TEXT,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    try_once INTEGER NOT NULL CHECK(try_once IN (0,1)),
    missed_policy TEXT NOT NULL CHECK(missed_policy IN ('skip','run_once')),
    quiet_hours_json TEXT,
    deliver_to_group_id TEXT,
    next_run_at INTEGER,
    last_run_at INTEGER,
    last_status TEXT CHECK(last_status IN ('running','completed','suppressed','failed','interrupted')),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS native_routines_due ON native_routines(next_run_at,id) WHERE enabled=1;
  CREATE INDEX IF NOT EXISTS native_routines_bot ON native_routines(bot_id);
  CREATE TABLE IF NOT EXISTS native_routine_runs(
    id TEXT PRIMARY KEY NOT NULL,
    routine_id TEXT NOT NULL REFERENCES native_routines(id) ON DELETE CASCADE,
    bot_id TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual','catchup')),
    status TEXT NOT NULL CHECK(status IN ('running','completed','suppressed','failed','interrupted')),
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    output_text TEXT,
    error TEXT,
    delivered INTEGER NOT NULL DEFAULT 0 CHECK(delivered IN (0,1))
  );
  CREATE UNIQUE INDEX IF NOT EXISTS native_routine_single_flight ON native_routine_runs(routine_id) WHERE status='running';
  CREATE INDEX IF NOT EXISTS native_routine_run_history ON native_routine_runs(routine_id,started_at);
  CREATE INDEX IF NOT EXISTS native_routine_runs_started ON native_routine_runs(started_at);
  -- Runs whose time passed while nothing could start them. The run row itself reads as suppressed,
  -- which the previous release shows as skipped, with the reason.
  CREATE TABLE IF NOT EXISTS native_missed_runs(run_id TEXT PRIMARY KEY NOT NULL REFERENCES native_routine_runs(id) ON DELETE CASCADE);
  -- Settled runs whose alert is not saved yet, written with the run so a failed alert is tried again.
  CREATE TABLE IF NOT EXISTS native_unannounced_runs(run_id TEXT PRIMARY KEY NOT NULL REFERENCES native_routine_runs(id) ON DELETE CASCADE);
  -- Runs whose output may repeat their owner's mail or calendar, so a group chat never gets it as context.
  CREATE TABLE IF NOT EXISTS native_owner_only_runs(run_id TEXT PRIMARY KEY NOT NULL REFERENCES native_routine_runs(id) ON DELETE CASCADE);
  -- Group chats a run could not post to.
  CREATE TABLE IF NOT EXISTS native_run_room_failures(run_id TEXT NOT NULL REFERENCES native_routine_runs(id) ON DELETE CASCADE,room_id TEXT NOT NULL,room_name TEXT NOT NULL,PRIMARY KEY(run_id,room_id));
  CREATE TABLE IF NOT EXISTS native_run_room_outbox(
    run_id TEXT NOT NULL REFERENCES native_routine_runs(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL, message_id TEXT NOT NULL UNIQUE, payload_json TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL, created_at INTEGER NOT NULL,
    PRIMARY KEY(run_id,room_id)
  );
  CREATE INDEX IF NOT EXISTS native_room_retry_due ON native_run_room_outbox(retry_at);
  -- END native_routines
  -- BEGIN reminders
  -- One alert at an exact time. fired_at is set in the transaction that queues its notification.
  CREATE TABLE IF NOT EXISTS reminders(id TEXT PRIMARY KEY NOT NULL,recipient_id TEXT NOT NULL REFERENCES users(id),creator_id TEXT NOT NULL REFERENCES users(id),bot_id TEXT,text TEXT NOT NULL,due_at INTEGER NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL,fired_at INTEGER,done_at INTEGER,cancelled_at INTEGER);
  CREATE INDEX IF NOT EXISTS reminders_waiting ON reminders(fired_at, due_at);
  -- The timezone each member's device last reported, for showing them times.
  CREATE TABLE IF NOT EXISTS member_timezones(user_id TEXT PRIMARY KEY NOT NULL REFERENCES users(id),timezone TEXT NOT NULL,updated_at INTEGER NOT NULL);
  -- END reminders
  -- BEGIN lists
  -- Shared by the whole household. Removed and deleted rows stay until retention, for Undo.
  CREATE TABLE IF NOT EXISTS household_lists(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,created_by TEXT REFERENCES users(id),created_at INTEGER NOT NULL,deleted_at INTEGER);
  CREATE TABLE IF NOT EXISTS household_list_items(id TEXT PRIMARY KEY NOT NULL,list_id TEXT NOT NULL REFERENCES household_lists(id) ON DELETE CASCADE,text TEXT NOT NULL,added_by TEXT REFERENCES users(id),added_bot_id TEXT,added_at INTEGER NOT NULL,checked_by TEXT REFERENCES users(id),checked_bot_id TEXT,checked_at INTEGER,removed_at INTEGER);
  CREATE INDEX IF NOT EXISTS household_list_items_list ON household_list_items(list_id);
  -- END lists
  -- BEGIN memory_skills
  -- Each bot's memory entries and skills, versioned. A pending_review item has never been approved: its only
  -- content is a pending proposal, and it is deleted when its last proposal is rejected.
  CREATE TABLE IF NOT EXISTS bot_memory_entries(
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('memory','user')),
    key TEXT NOT NULL,
    content TEXT NOT NULL,
    source_task_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('active','pending_review','retired')),
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(bot_id,key)
  );
  -- Every change and every proposal, with the state before and after it. A pending row is a proposal for the
  -- item's next version; it applies only while the item is still at the version before it. key is kept here
  -- so a rejected proposal for a deleted pending_review entry still reads.
  CREATE TABLE IF NOT EXISTS bot_memory_revisions(
    id TEXT PRIMARY KEY NOT NULL,
    entry_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    key TEXT NOT NULL,
    version INTEGER NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('create','update','retire','restore','import','undo')),
    status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected')),
    previous_content TEXT,
    next_content TEXT NOT NULL,
    previous_status TEXT,
    next_status TEXT NOT NULL,
    reason TEXT NOT NULL,
    source_task_id TEXT,
    actor TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    undoes TEXT,
    undone_by TEXT
  );
  CREATE INDEX IF NOT EXISTS bot_memory_revisions_bot ON bot_memory_revisions(bot_id,created_at);
  CREATE INDEX IF NOT EXISTS bot_memory_revisions_entry ON bot_memory_revisions(entry_id,status);
  CREATE TABLE IF NOT EXISTS bot_skills(
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    body_markdown TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','pending_review','retired')),
    version INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE(bot_id,slug)
  );
  CREATE TABLE IF NOT EXISTS bot_skill_revisions(
    id TEXT PRIMARY KEY NOT NULL,
    skill_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    version INTEGER NOT NULL,
    action TEXT NOT NULL CHECK(action IN ('create','update','retire','restore','import','undo')),
    status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected')),
    previous_body TEXT,
    next_body TEXT NOT NULL,
    previous_title TEXT,
    next_title TEXT NOT NULL,
    previous_description TEXT,
    next_description TEXT NOT NULL,
    previous_status TEXT,
    next_status TEXT NOT NULL,
    reason TEXT NOT NULL,
    source_task_id TEXT,
    actor TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    undoes TEXT,
    undone_by TEXT
  );
  CREATE INDEX IF NOT EXISTS bot_skill_revisions_bot ON bot_skill_revisions(bot_id,created_at);
  CREATE INDEX IF NOT EXISTS bot_skill_revisions_skill ON bot_skill_revisions(skill_id,status);
  -- A bot without a row here uses the defaults: review required, 12000 characters, 40 skills.
  CREATE TABLE IF NOT EXISTS bot_learning_settings(
    bot_id TEXT PRIMARY KEY NOT NULL,
    auto_apply INTEGER NOT NULL DEFAULT 0 CHECK(auto_apply IN (0,1)),
    memory_char_budget INTEGER NOT NULL DEFAULT 12000,
    skill_count_budget INTEGER NOT NULL DEFAULT 40,
    last_pruned_at INTEGER
  );
  -- END memory_skills
  -- BEGIN native_tasks
  CREATE TABLE IF NOT EXISTS native_tasks(
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    title TEXT NOT NULL,
    notes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('working','needs_input','ready_for_review','done')),
    summary TEXT,
    source_message_id TEXT,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    completed_at INTEGER,
    completed_by TEXT
  );
  CREATE INDEX IF NOT EXISTS native_tasks_bot_status ON native_tasks(bot_id,status,updated_at);
  CREATE TABLE IF NOT EXISTS native_task_requests(
    user_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(user_id,request_id)
  );
  -- END native_tasks
  -- BEGIN action_confirmations
  CREATE TABLE IF NOT EXISTS action_confirmations(
    id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('send_email','delete_data','publish','payment','external_write')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    target TEXT,
    payload_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL CHECK(status IN ('pending','approved','declined','expired')),
    decided_by TEXT,
    decision_note TEXT,
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS action_confirmations_bot_status ON action_confirmations(bot_id,status,created_at);
  CREATE INDEX IF NOT EXISTS action_confirmations_decided ON action_confirmations(decided_at) WHERE status<>'pending';
  -- END action_confirmations
  -- BEGIN bot_channels
  CREATE TABLE IF NOT EXISTS bot_channels(
    bot_id TEXT PRIMARY KEY NOT NULL,
    parent_bot_id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_channels_owner_parent ON bot_channels(owner_id,parent_bot_id,created_at);
  CREATE TABLE IF NOT EXISTS bot_channel_requests(
    user_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    parent_bot_id TEXT NOT NULL,
    topic TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY(user_id,request_id)
  );
  -- END bot_channels
  -- BEGIN morning_briefs_and_shared_memory
  CREATE TABLE IF NOT EXISTS morning_brief_jobs(
    bot_id TEXT NOT NULL,
    job_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    removed_at INTEGER,
    PRIMARY KEY(bot_id,job_id)
  );
  -- Backfill recipients for active Morning Brief routines created before recipient sets were recorded.
  INSERT OR IGNORE INTO routine_profile_recipients(bot_id,routine_id,user_id)
    SELECT m.bot_id,m.job_id,m.user_id
    FROM morning_brief_jobs m
    WHERE m.removed_at IS NULL
      AND NOT EXISTS(
        SELECT 1 FROM routine_recipient_sets s
        WHERE s.bot_id=m.bot_id AND s.routine_id=m.job_id
      );
  INSERT OR IGNORE INTO routine_recipient_sets(bot_id,routine_id)
    SELECT m.bot_id,m.job_id
    FROM morning_brief_jobs m
    WHERE m.removed_at IS NULL
      AND NOT EXISTS(
        SELECT 1 FROM routine_recipient_sets s
        WHERE s.bot_id=m.bot_id AND s.routine_id=m.job_id
      );
  -- Opt-in toggle for sharing a personal bot's user facts across its owner's other personal bots.
  CREATE TABLE IF NOT EXISTS bot_shared_memory_prefs(
    bot_id TEXT PRIMARY KEY NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1))
  );
  -- END morning_briefs_and_shared_memory
  -- BEGIN persistent_harness_sessions
  CREATE TABLE IF NOT EXISTS bot_harness_sessions(
    bot_id TEXT PRIMARY KEY NOT NULL,
    harness TEXT NOT NULL,
    model TEXT NOT NULL,
    provider_session_id TEXT NOT NULL,
    base_fingerprint TEXT NOT NULL,
    last_seq INTEGER NOT NULL DEFAULT 0,
    context_tokens INTEGER,
    context_window INTEGER,
    synced_memory_hash TEXT NOT NULL DEFAULT '',
    synced_tasks_hash TEXT NOT NULL DEFAULT '',
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_session_summaries(
    bot_id TEXT PRIMARY KEY NOT NULL,
    through_seq INTEGER NOT NULL,
    summary_markdown TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- The last running cost each provider session reported, to tell what one turn added.
  CREATE TABLE IF NOT EXISTS usage_cost_sessions(
    session_id TEXT PRIMARY KEY,
    bot_id TEXT NOT NULL,
    total_usd REAL NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- Where background review of each chat has got to: rows up to these sequences are done.
  CREATE TABLE IF NOT EXISTS bot_maintenance_cursors(
    bot_id TEXT PRIMARY KEY NOT NULL,
    learned_seq INTEGER NOT NULL,
    checkpoint_seq INTEGER NOT NULL,
    learning_failures INTEGER NOT NULL DEFAULT 0,
    checkpoint_failures INTEGER NOT NULL DEFAULT 0
  );
  -- END persistent_harness_sessions
  -- BEGIN turn_usage
  CREATE TABLE IF NOT EXISTS turn_usage(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    bot_id TEXT NOT NULL,
    run_id TEXT,
    model TEXT,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    context_tokens INTEGER,
    context_window INTEGER,
    recorded_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS turn_usage_bot_recorded ON turn_usage(bot_id,recorded_at);
  CREATE INDEX IF NOT EXISTS turn_usage_recorded ON turn_usage(recorded_at);
  CREATE INDEX IF NOT EXISTS turn_usage_bot_run ON turn_usage(bot_id,run_id);
  -- END turn_usage
  -- The last good provider usage read for each account, so Usage answers at once after a restart.
  CREATE TABLE IF NOT EXISTS account_usage_snapshots(key TEXT PRIMARY KEY,value TEXT NOT NULL,settled_at INTEGER NOT NULL);
`;

export const schemaVersion = migrations.length;
export function savedItemPointerKey(pointer: {
  kind: string;
  botId: string;
  sessionId?: string;
  messageId?: string;
  routineId?: string;
  resultId?: string;
}): string {
  return JSON.stringify([
    pointer.kind,
    pointer.botId,
    pointer.sessionId,
    pointer.messageId,
    pointer.routineId,
    pointer.resultId,
  ]);
}
// Older releases write native_tasks by named columns, so these additions allow rollback.
function migrateTrackedTasks(db: DatabaseSync) {
  addColumn(db, "native_tasks", "revision", "INTEGER NOT NULL DEFAULT 1");
  addColumn(db, "native_tasks", "delivery_state", "TEXT");
  addColumn(db, "native_tasks", "delivery_sender", "TEXT");
  addColumn(db, "native_tasks", "delivery_text", "TEXT");
  addColumn(db, "native_tasks", "follow_up_at", "INTEGER");
}
// Trial receipts outlive their routine's run history, which cascades on routine deletion.
function migrateRoutineReceipts(db: DatabaseSync) {
  addColumn(db, "native_routine_runs", "skip_reason", "TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS native_trial_receipts(
    request_id TEXT PRIMARY KEY NOT NULL,
    bot_id TEXT NOT NULL,
    routine_id TEXT NOT NULL,
    sender_id TEXT NOT NULL,
    run_id TEXT UNIQUE,
    started_at INTEGER,
    finished_at INTEGER,
    status TEXT NOT NULL,
    message TEXT
  )`);
  // Before durable receipts, even "uncertain" requests may already have delivered.
  // Never dispatch these IDs again. Unknown outcomes have no invented timestamp.
  db.exec(`INSERT OR IGNORE INTO native_trial_receipts(request_id, bot_id, routine_id, sender_id, status, message)
    SELECT request_id, bot_id, routine_id, user_id,
      CASE WHEN status IN ('completed','failed','skipped') THEN status ELSE 'uncertain' END,
      'No detailed receipt was saved. Check the routine history before starting another run.'
    FROM routine_trials`);
}
// Routines that existed before the setting keep signing in as they did. New ones start without it,
// as do check-ins and morning briefs, which run on mail and calendars nobody has read yet.
// Older releases write native_routines by named columns, so the addition allows rollback.
function migrateRoutineAllowance(db: DatabaseSync) {
  if (!addColumn(db, "native_routines", "unattended_actions", "INTEGER NOT NULL DEFAULT 0")) return;
  db.exec(`UPDATE native_routines SET unattended_actions=1 WHERE NOT EXISTS (
    SELECT 1 FROM check_in_jobs j WHERE j.bot_id=native_routines.bot_id AND j.job_id=native_routines.id
  ) AND NOT EXISTS (
    SELECT 1 FROM morning_brief_jobs j WHERE j.bot_id=native_routines.bot_id AND j.job_id=native_routines.id
  )`);
}
// Older releases insert turn_usage by named columns, so these additions allow rollback.
function migrateUsageDetail(db: DatabaseSync) {
  addColumn(db, "turn_usage", "cached_input_tokens", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "turn_usage", "source", "TEXT");
  addColumn(db, "turn_usage", "cost_usd", "REAL");
}
/** Returns whether the column was added now. */
function addColumn(db: DatabaseSync, table: string, column: string, definition: string) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (columns.some((existing) => existing.name === column)) return false;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  return true;
}
// A release briefly versioned bot_visibility_periods and bot_names as migration 3. Those tables
// are now additions, so such a database returns to version 2, which the previous release opens.
function unversionAdditions(db: DatabaseSync) {
  const version = (db.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  const tables = new Set(
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]
    ).map((row) => row.name),
  );
  if (
    version === 3 &&
    migrations.length === 2 &&
    tables.has("bot_visibility_periods") &&
    tables.has("bot_names")
  )
    db.exec("PRAGMA user_version=2");
}
function migrate(db: DatabaseSync) {
  unversionAdditions(db);
  const current = (db.prepare("PRAGMA user_version").get() as { user_version: number })
    .user_version;
  if (current > migrations.length)
    throw new Error(
      `The app database uses schema version ${current}, but this release supports up to ${migrations.length}. Run a matching release or restore a backup.`,
    );
  for (let version = current; version < migrations.length; version++) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const migration = migrations[version];
      if (migration) migration(db);
      db.exec(`PRAGMA user_version=${version + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

// Statements built from a variable number of placeholders, such as IN lists, add one entry per
// shape; past this many the oldest is dropped and compiled again on its next use.
const STATEMENT_CACHE = 256;
/**
 * A connection that compiles each SQL text once. Repositories call prepare() on every use, and
 * compiling costs about ten times the run of a short query. Every call returns rows eagerly
 * (all, get, run), or iterates without touching the database until it finishes, so one statement
 * is never stepped by two callers at once.
 */
class CachedDatabase extends DatabaseSync {
  readonly #statements = new Map<string, StatementSync>();
  override prepare(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement) return statement;
    statement = super.prepare(sql);
    if (this.#statements.size >= STATEMENT_CACHE)
      this.#statements.delete(this.#statements.keys().next().value!);
    this.#statements.set(sql, statement);
    return statement;
  }
  override close() {
    this.#statements.clear();
    super.close();
  }
}

/**
 * The one SQLite connection every store repository shares, with its one transaction helper.
 * A transaction opened inside another joins it, and commits or rolls back with the outer one.
 */
export class StoreDatabase {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new CachedDatabase(path);
    if (path !== ":memory:") chmodSync(path, 0o600);
    // node:sqlite blocks the event loop, so a commit that waits on fsync stalls every request and
    // stream. In WAL mode NORMAL syncs at checkpoints instead: the database cannot corrupt, but a
    // power loss or OS crash, not an app crash, can roll back the last few commits.
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;",
    );
    migrate(this.db);
    this.db.exec(additions);
    this.transaction(() => {
      if (addColumn(this.db, "transcript_messages", "file_names", "TEXT")) {
        this.db.exec(
          `UPDATE transcript_messages SET file_names=${fileNames("files_json")} WHERE files_json IS NOT NULL`,
        );
      }
    });
    migrateUsageDetail(this.db);
    this.transaction(() => {
      installRoutineSearch(this.db);
      this.db.exec(transcriptSearchSchema);
      dropLegacyTranscriptFtsIfReady(this);
    });
    migrateTrackedTasks(this.db);
    migrateRoutineReceipts(this.db);
    addColumn(this.db, "native_routines", "revision", "INTEGER NOT NULL DEFAULT 1");
    addColumn(this.db, "native_routines", "deferred_due_at", "INTEGER");
    this.transaction(() => migrateRoutineAllowance(this.db));
    // Rollback-safe: older releases neither read nor write it.
    addColumn(this.db, "action_confirmations", "approve_label", "TEXT");
    addColumn(this.db, "action_confirmations", "origin_json", "TEXT");
    // Provider account metadata. Rollback-safe: older releases ignore these nullable columns.
    addColumn(this.db, "bot_credentials", "source", "TEXT");
    addColumn(this.db, "bot_credentials", "use_host_home", "INTEGER");
    for (const column of ["key_hint", "account_label", "last_state", "last_detail"])
      addColumn(this.db, "bot_credentials", column, "TEXT");
    addColumn(this.db, "bot_credentials", "checked_at", "INTEGER");
    // Rollback-safe: older releases neither read nor write it.
    addColumn(this.db, "bot_harness_sessions", "seen_run_ids", "TEXT NOT NULL DEFAULT '[]'");
    addColumn(this.db, "native_group_messages", "files_json", "TEXT");
    addColumn(this.db, "reminders", "snoozed_at", "INTEGER");
    addColumn(this.db, "bot_queue", "edit_revision", "INTEGER NOT NULL DEFAULT 1");
    this.migrateManagedBotsTable();
    addColumn(this.db, "managed_bots", "fallbacks", "TEXT");
    this.migrateTranscriptSyncTable();
    this.db.exec("UPDATE managed_bots SET owner_id='' WHERE shared=1 AND owner_id<>''");
    this.db.exec(
      "INSERT INTO notification_ingestion(event_id) SELECT id FROM notification_events e WHERE NOT EXISTS(SELECT 1 FROM notification_ingestion i WHERE i.event_id=e.id) ORDER BY e.rowid",
    );
    this.backfillSettlements();
    this.normalizeNativeSavedItems();
  }
  /**
   * Rebuilds legacy `managed_bots` tables whose CHECK constraint exempted `harness = 'hermes'`
   * from requiring a credential. Unarchived legacy rows with a NULL credential are archived
   * in place so existing databases open and satisfy the stricter native-only constraint.
   */
  private migrateManagedBotsTable() {
    const schema = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='managed_bots'")
      .get() as { sql: string | null } | undefined;
    if (!schema?.sql || !/harness\s*=\s*'hermes'/i.test(schema.sql)) return;
    const now = Date.now();
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE managed_bots_new(
          id TEXT PRIMARY KEY NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL,
          instructions TEXT NOT NULL,
          harness TEXT NOT NULL,
          model TEXT NOT NULL,
          provider TEXT NOT NULL,
          reasoning TEXT NOT NULL,
          speed TEXT NOT NULL,
          owner_id TEXT NOT NULL,
          owner_os_user TEXT NOT NULL,
          shared INTEGER NOT NULL CHECK(shared IN (0,1)),
          credential_id TEXT REFERENCES bot_credentials(id) ON DELETE SET NULL,
          enabled_tools TEXT NOT NULL,
          enabled_skills TEXT NOT NULL,
          enabled_mcp_servers TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          archived_at INTEGER,
          CHECK(archived_at IS NOT NULL OR credential_id IS NOT NULL)
        );
      `);
      this.db
        .prepare(
          `INSERT INTO managed_bots_new(
            id,name,description,instructions,harness,model,provider,reasoning,speed,owner_id,
            owner_os_user,shared,credential_id,enabled_tools,enabled_skills,enabled_mcp_servers,
            created_at,updated_at,archived_at
          )
          SELECT
            id,name,description,instructions,harness,model,provider,reasoning,speed,owner_id,
            owner_os_user,shared,credential_id,enabled_tools,enabled_skills,enabled_mcp_servers,
            created_at,updated_at,
            CASE WHEN archived_at IS NULL AND credential_id IS NULL THEN COALESCE(updated_at,created_at,?) ELSE archived_at END
          FROM managed_bots`,
        )
        .run(now);
      this.db.exec(`
        DROP TABLE managed_bots;
        ALTER TABLE managed_bots_new RENAME TO managed_bots;
        CREATE INDEX IF NOT EXISTS managed_bots_credential ON managed_bots(credential_id,archived_at);
        CREATE INDEX IF NOT EXISTS managed_bots_created ON managed_bots(created_at,id);
      `);
    });
  }
  /**
   * Rebuilds legacy `transcript_sync` tables that allowed `canonical_source='hermes'`,
   * normalizing legacy `'hermes'` rows to `'local'` while keeping the legacy shadow-diff columns
   * defaulted so rolling back to the previous release remains safe.
   */
  private migrateTranscriptSyncTable() {
    const schema = this.db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='transcript_sync'")
      .get() as { sql: string | null } | undefined;
    if (!schema?.sql || !/'hermes'/i.test(schema.sql)) return;
    this.transaction(() => {
      this.db.exec(`
        CREATE TABLE transcript_sync_new(
          bot_id TEXT PRIMARY KEY,
          source_runtime TEXT NOT NULL,
          canonical_source TEXT NOT NULL DEFAULT 'local' CHECK(canonical_source IN ('local')),
          last_synced_at INTEGER,
          last_message_id TEXT,
          message_count INTEGER NOT NULL DEFAULT 0,
          last_allocated_seq INTEGER NOT NULL DEFAULT 0,
          shadow_mismatch_count INTEGER NOT NULL DEFAULT 0,
          last_mismatch_at INTEGER
        );
        INSERT INTO transcript_sync_new(
          bot_id,source_runtime,canonical_source,last_synced_at,last_message_id,message_count,last_allocated_seq,shadow_mismatch_count,last_mismatch_at
        )
        SELECT
          bot_id,
          CASE WHEN source_runtime='hermes' THEN 'local' ELSE source_runtime END,
          'local',
          last_synced_at,
          last_message_id,
          message_count,
          last_allocated_seq,
          0,
          NULL
        FROM transcript_sync;
        DROP TABLE transcript_sync;
        ALTER TABLE transcript_sync_new RENAME TO transcript_sync;
      `);
    });
  }
  /**
   * Normalizes `saved_items` session rows for managed bots so `sessionId` equals `botId` and
   * `pointer_key` matches the canonical tuple. Deduplicates pre-existing rows that collide on
   * `(user_id, bot_id, message_id)` deterministically by keeping the earliest rowid, preserving
   * its `id` when no conflict exists. Idempotent across restarts.
   */
  private normalizeNativeSavedItems() {
    const managedBotIds = new Set(
      (this.db.prepare("SELECT id FROM managed_bots").all() as { id: string }[]).map(
        (row) => row.id,
      ),
    );
    if (!managedBotIds.size) return;
    const rows = this.db
      .prepare(
        "SELECT rowid, id, user_id AS userId, pointer_key AS pointerKey, value FROM saved_items WHERE json_valid(value) AND json_extract(value,'$.kind')='session' ORDER BY rowid ASC",
      )
      .all() as {
      rowid: number;
      id: string;
      userId: string;
      pointerKey: string;
      value: string;
    }[];
    if (!rows.length) return;
    type Candidate = {
      id: string;
      userId: string;
      pointerKey: string;
      canonicalKey: string;
      item: Record<string, unknown> & {
        kind: string;
        botId: string;
        sessionId?: string;
        messageId?: string;
        routineId?: string;
        resultId?: string;
      };
    };
    const groups = new Map<string, Candidate[]>();
    for (const row of rows) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
      const item = parsed as Candidate["item"];
      if (
        item.kind !== "session" ||
        typeof item.botId !== "string" ||
        !managedBotIds.has(item.botId)
      )
        continue;
      const canonicalKey = savedItemPointerKey({
        kind: item.kind,
        botId: item.botId,
        sessionId: item.botId,
        ...(typeof item.messageId === "string" ? { messageId: item.messageId } : {}),
        ...(typeof item.routineId === "string" ? { routineId: item.routineId } : {}),
        ...(typeof item.resultId === "string" ? { resultId: item.resultId } : {}),
      });
      const groupKey = `${row.userId}\0${canonicalKey}`;
      const candidate: Candidate = {
        id: row.id,
        userId: row.userId,
        pointerKey: row.pointerKey,
        canonicalKey,
        item,
      };
      const list = groups.get(groupKey);
      if (list) list.push(candidate);
      else groups.set(groupKey, [candidate]);
    }
    let needsWrite = false;
    for (const group of groups.values()) {
      const [winner, ...duplicates] = group;
      if (!winner) continue;
      if (
        duplicates.length > 0 ||
        winner.pointerKey !== winner.canonicalKey ||
        winner.item.sessionId !== winner.item.botId
      ) {
        needsWrite = true;
        break;
      }
    }
    if (!needsWrite) return;
    this.transaction(() => {
      const deleteStmt = this.db.prepare("DELETE FROM saved_items WHERE id=?");
      const updateStmt = this.db.prepare(
        "UPDATE saved_items SET pointer_key=?, value=? WHERE id=?",
      );
      for (const group of groups.values()) {
        const [winner, ...duplicates] = group;
        if (!winner) continue;
        for (const dup of duplicates) deleteStmt.run(dup.id);
        if (
          winner.pointerKey !== winner.canonicalKey ||
          winner.item.sessionId !== winner.item.botId
        ) {
          const updatedValue = JSON.stringify({
            ...winner.item,
            sessionId: winner.item.botId,
          });
          updateStmt.run(winner.canonicalKey, updatedValue, winner.id);
        }
      }
    });
  }
  /**
   * Records run outcomes that a previous release, after a rollback, recorded without settlements.
   * Only events ingested since the last backfill are read: ingestion IDs only grow, so anything
   * recorded since, by this release or another, is past the watermark.
   */
  private backfillSettlements() {
    this.transaction(() => {
      const watermark = Number(
        (
          this.db.prepare("SELECT value FROM metadata WHERE key='settlement_backfill'").get() as
            | { value: string }
            | undefined
        )?.value ?? 0,
      );
      this.db
        .prepare(`INSERT OR IGNORE INTO run_settlements(bot_id,run_id,ingestion_id) SELECT json_extract(e.value,'$.botId'),json_extract(e.value,'$.runId'),i.id
        FROM notification_ingestion i JOIN notification_events e ON e.id=i.event_id
        WHERE i.id>? AND json_extract(e.value,'$.kind') IN ('completed','failed','interrupted') AND json_extract(e.value,'$.runId') IS NOT NULL AND json_extract(e.value,'$.botId') IS NOT NULL`)
        .run(watermark);
      const latest = (
        this.db.prepare("SELECT max(id) AS id FROM notification_ingestion").get() as {
          id: number | null;
        }
      ).id;
      if (latest !== null && latest > watermark)
        this.db
          .prepare(
            "INSERT INTO metadata VALUES('settlement_backfill',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
          )
          .run(String(latest));
    });
  }
  /**
   * Changes when either this connection writes (`total_changes()`) or another connection commits
   * (`pragma_data_version`). Read before scanning so a concurrent write can only trigger an extra pass.
   */
  changeMark(): string {
    const row = this.db
      .prepare(
        "SELECT total_changes() AS writes, data_version AS external FROM pragma_data_version",
      )
      .get() as { writes: number; external: number };
    return `${row.writes}:${row.external}`;
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    if (this.db.isTransaction) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const r = fn();
      this.db.exec("COMMIT");
      return r;
    } catch (e) {
      // SQLite ends the transaction itself on some errors, such as a full disk.
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw e;
    }
  }
}
