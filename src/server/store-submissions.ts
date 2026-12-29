import { submissionConflictMessage, type ErrorCode } from "../shared/errors.js";
import type { Submission, SubmissionReceipt, User } from "../shared/types.js";
import { httpError } from "./http-error.js";
import type { DraftRepository } from "./store-drafts.js";
import type { StoreDatabase } from "./store-database.js";

/** Why this server or runtime rejected a submission, recorded so retries and audits know the reason code. */
export type RejectionReason = ErrorCode;
type StoredReceipt = SubmissionReceipt & { reason?: RejectionReason };
// Releases before reasons were recorded stored only this exact sentence. It stays frozen even if
// the message clients see is reworded, and is checked only for rows that carry no reason.
const legacyInterruptionMessage = "Review the interrupted task before starting another message.";
const legacyReason = (receipt: SubmissionReceipt): RejectionReason | undefined =>
  receipt.status === "rejected" && receipt.message === legacyInterruptionMessage
    ? "interruption_pending"
    : undefined;

type Intent = { created: boolean; receipt: SubmissionReceipt; input: Submission };

/**
 * A looked-up receipt merged with what this server recorded of the runtime's admission answer, while both
 * say the message was accepted. The lookup's turn wins when present; otherwise the recorded turn is kept.
 * Only the recorded receipt carries the admitted version.
 */
export function withAdmission(
  looked: SubmissionReceipt,
  recorded?: SubmissionReceipt,
): SubmissionReceipt {
  if (looked.status !== "accepted" || recorded?.status !== "accepted") return looked;
  const turn = looked.turn ?? recorded.turn;
  return {
    ...looked,
    ...(turn ? { turn } : {}),
    ...(recorded.admittedVersion ? { admittedVersion: recorded.admittedVersion } : {}),
  };
}

/** Message admission receipts, run participants and approval attribution. */
export class SubmissionRepository {
  constructor(
    private readonly database: StoreDatabase,
    private readonly drafts: DraftRepository,
  ) {}
  private get db() {
    return this.database.db;
  }
  intent(input: Submission): Intent {
    return this.database.transaction(() => this.record(input));
  }
  /**
   * Records a retry's intent as the one retry of its failed turn: an assistant, the message it
   * retries and the run that failed, '' without one. When another request claimed that turn
   * first, nothing is recorded and that request's receipt comes back instead, so every device
   * that retries the same failure follows one request.
   */
  claimRetry(
    runId: string,
    input: Submission & { retryOf: string },
  ): Intent | { claimed: SubmissionReceipt } {
    return this.database.transaction(() => {
      const claim = this.db
        .prepare("SELECT request_id FROM retry_claims WHERE bot_id=? AND retry_of=? AND run_id=?")
        .get(input.botId, input.retryOf, runId) as { request_id: string } | undefined;
      // The same ID from another person, or with differently copied text, follows it too.
      const first = claim ? this.submission(claim.request_id) : undefined;
      if (first && JSON.stringify(first.input) !== JSON.stringify(input))
        return { claimed: first.receipt };
      const intent = this.record(input);
      this.db
        .prepare(
          "INSERT OR REPLACE INTO retry_claims(bot_id,retry_of,run_id,request_id,created_at) VALUES(?,?,?,?,?)",
        )
        .run(input.botId, input.retryOf, runId, input.requestId, Date.now());
      return intent;
    });
  }
  /** The retries claimed for an assistant's failed run, '' without one, with their current receipts. */
  retryClaims(botId: string, runId: string) {
    return (
      this.db
        .prepare("SELECT retry_of,request_id FROM retry_claims WHERE bot_id=? AND run_id=?")
        .all(botId, runId) as { retry_of: string; request_id: string }[]
    ).flatMap((claim) => {
      const receipt = this.submission(claim.request_id)?.receipt;
      return receipt ? [{ retryOf: claim.retry_of, receipt }] : [];
    });
  }
  private record(input: Submission): Intent {
    const previous = this.submission(input.requestId);
    if (previous) {
      if (JSON.stringify(previous.input) !== JSON.stringify(input))
        throw httpError(409, submissionConflictMessage, { code: "submission_conflict" });
      return { created: false, ...previous };
    }
    const receipt: SubmissionReceipt = {
      requestId: input.requestId,
      status: "uncertain",
      message: "Waiting for confirmed admission. This message will never be automatically resent.",
    };
    this.db
      .prepare("INSERT INTO submissions VALUES(?,?,?,?,?,?)")
      .run(
        input.requestId,
        input.botId,
        input.senderId,
        JSON.stringify(input),
        JSON.stringify(receipt),
        Date.now(),
      );
    return { created: true, receipt, input };
  }
  submission(id: string) {
    const row = this.db
      .prepare("SELECT payload,receipt FROM submissions WHERE request_id=?")
      .get(id) as { payload: string; receipt: string } | undefined;
    if (!row) return undefined;
    const { reason, ...receipt } = JSON.parse(row.receipt) as StoredReceipt;
    return {
      input: JSON.parse(row.payload) as Submission,
      receipt,
      reason: reason ?? legacyReason(receipt),
    };
  }
  submissionForMessage(botId: string, messageId: string) {
    const row = this.db
      .prepare(
        "SELECT request_id FROM submissions WHERE bot_id=? AND json_extract(receipt,'$.messageId')=?",
      )
      .get(botId, messageId) as { request_id: string } | undefined;
    return row ? this.submission(row.request_id) : undefined;
  }
  /** Canonical IDs are local to a bot. Only a miss falls back to a globally unique request ID. */
  messageSenders(botId: string, messageIds: string[]) {
    const senders = new Map<string, Pick<User, "id" | "name">>();
    if (!messageIds.length) return senders;
    // Drive both index probes from the window, keeping the first matching receipt as .get() does.
    const rows = this.db
      .prepare(
        `SELECT ids.value AS messageId,u.id,u.name FROM json_each(?) AS ids
         JOIN users u ON u.id=coalesce(
           (SELECT sender_id FROM submissions
            WHERE bot_id=? AND json_extract(receipt,'$.messageId')=ids.value
            ORDER BY rowid LIMIT 1),
           (SELECT sender_id FROM submissions WHERE request_id=ids.value)
         )`,
      )
      .all(JSON.stringify([...new Set(messageIds)]), botId) as {
      messageId: string;
      id: string;
      name: string;
    }[];
    for (const { messageId, id, name } of rows) senders.set(messageId, { id, name });
    return senders;
  }
  oldestUncertain(since: number) {
    return this.db
      .prepare(
        "SELECT min(created_at) AS oldest FROM submissions WHERE json_extract(receipt,'$.status')='uncertain' AND created_at>?",
      )
      .get(since)!.oldest as number | null;
  }
  pending() {
    // Matches the submissions_status expression index; settled history is never scanned.
    return (
      this.db
        .prepare(
          "SELECT request_id FROM submissions WHERE json_extract(receipt,'$.status')='uncertain' ORDER BY created_at",
        )
        .all() as {
        request_id: string;
      }[]
    ).map((r) => this.submission(r.request_id)!);
  }
  /** A reason stays with the stored receipt, never with the one clients receive. */
  receipt(receipt: SubmissionReceipt, reason?: RejectionReason, reviewedInterruption = false) {
    this.database.transaction(() => {
      const previous = this.submission(receipt.requestId);
      // Settled admission is final. Late lookups and failed transport callbacks cannot undo it.
      if (previous && previous.receipt.status !== "uncertain") {
        if (previous.receipt.status === receipt.status) {
          // A later authoritative receipt can fill in IDs without erasing earlier evidence.
          receipt = { ...receipt, ...previous.receipt };
          reason ??= previous.reason;
        } else if (!(reviewedInterruption && previous.reason === "interruption_pending")) return;
      }
      const stored: StoredReceipt = reason ? { ...receipt, reason } : receipt;
      this.db
        .prepare("UPDATE submissions SET receipt=? WHERE request_id=?")
        .run(JSON.stringify(stored), receipt.requestId);
      const row = this.submission(receipt.requestId);
      // A retry resends an earlier message, never the draft, which stays the person's own. A typed stop phrase
      // (`turn: "none"`) sent nothing to the assistant, so its words and files stay too.
      if (
        row &&
        receipt.status === "accepted" &&
        receipt.turn !== "none" &&
        previous?.receipt.status !== "accepted" &&
        row.input.retryOf === undefined
      )
        this.drafts.clearSubmittedDraft(
          row.input.senderId,
          row.input.botId,
          {
            text: row.input.text,
            attachments: row.input.attachments ?? [],
          },
          row.input.draftBaseRevision,
        );
      if (row && receipt.runId) this.participate(receipt.runId, row.input.senderId);
    });
  }
  participate(runId: string, userId: string) {
    this.db.prepare("INSERT OR IGNORE INTO participants VALUES(?,?)").run(runId, userId);
  }
  participants(runId: string) {
    return (
      this.db.prepare("SELECT user_id FROM participants WHERE run_id=?").all(runId) as {
        user_id: string;
      }[]
    ).map((row) => row.user_id);
  }
  /** Records who sent a group chat message, keyed by the event appended for it. */
  attributeGroupMessage(roomId: string, eventId: string, userId: string) {
    this.db
      .prepare(
        "INSERT OR IGNORE INTO group_senders(room_id,event_id,user_id,created_at) VALUES(?,?,?,?)",
      )
      .run(roomId, eventId, userId, Date.now());
  }
  /** The recorded sender of each of these group events that has one. */
  groupSenders(roomId: string, eventIds: string[]) {
    const senders = new Map<string, string>();
    const unique = [...new Set(eventIds)];
    if (!unique.length) return senders;
    const rows = this.db
      .prepare(
        "SELECT event_id AS eventId,user_id AS userId FROM group_senders WHERE room_id=? AND event_id IN (SELECT value FROM json_each(?))",
      )
      .all(roomId, JSON.stringify(unique)) as { eventId: string; userId: string }[];
    for (const row of rows) senders.set(row.eventId, row.userId);
    return senders;
  }
}
