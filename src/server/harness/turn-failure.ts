import type { Log } from "../logging.js";
import { isAuthenticationFailure } from "./driver.js";
import { sanitizeStderrExcerpt } from "./json-rpc-stdio.js";

/** The short ID a person can quote for a failed reply: the end of the run ID in the log. */
export const turnReference = (runId: string) => runId.slice(-8);

/** Where a turn stopped. `restart` is a reply a server exit cut off, found afterwards. */
export type TurnFailureStage = "start" | "provider" | "timeout" | "session_closed" | "restart";

export interface TurnFailure {
  botId: string;
  runId: string;
  driver: string;
  model: string;
  /** The account the attempt used, when it used a saved one. */
  credentialId?: string | undefined;
  stage: TurnFailureStage;
  /** Safe to log: redacted and length-capped. It never goes to a client. */
  reason: string;
}

const MAX_REASON = 300;

export interface TurnFailureOptions {
  log: Log;
  redact: (botId: string, text: string) => string;
  onAuthFailure?: ((failure: TurnFailure) => void) | undefined;
}

export function createTurnFailures({ log, redact, onAuthFailure }: TurnFailureOptions) {
  const safe = (failure: TurnFailure): TurnFailure => ({
    ...failure,
    reason: sanitizeStderrExcerpt(redact(failure.botId, failure.reason))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_REASON),
  });
  return {
    /** Each attempt a provider refused, including one that a retry or fallback then recovered. */
    attempt(failure: TurnFailure) {
      // Checked before redaction, which can remove the words that name the problem.
      if (!onAuthFailure || !isAuthenticationFailure(failure.reason)) return;
      try {
        onAuthFailure(safe(failure));
      } catch (error) {
        log.warn({ botId: failure.botId, err: String(error) }, "Sign-in failure hook failed");
      }
    },
    /** A turn that failed for good: one warning that the reference ID finds. */
    turn(failure: TurnFailure) {
      try {
        log.warn({ ...safe(failure), reference: turnReference(failure.runId) }, "Turn failed");
      } catch (error) {
        // Redaction reads the database. The failure is still logged, without its reason.
        log.warn(
          { ...failure, reason: "unavailable", reference: turnReference(failure.runId) },
          "Turn failed",
        );
        log.warn({ botId: failure.botId, err: String(error) }, "Failed to redact a turn failure");
      }
    },
  };
}
export type TurnFailures = ReturnType<typeof createTurnFailures>;
