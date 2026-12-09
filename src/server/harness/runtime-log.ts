import { quietLog, RepeatFilter, safeError, type Log } from "../logging.js";

export interface StageLogContext {
  botId?: string;
  stage: string;
  error: unknown;
}

export type StageLogger = (
  level: "warn" | "error",
  context: StageLogContext,
  message: string,
) => void;

/**
 * Structured logger for non-fatal background runtime stages, throttled with `RepeatFilter`
 * so recurring failures log immediately once and then summarize counts at most every 10 minutes.
 */
export function createStageLogger(log: Log = quietLog, now: () => number = Date.now): StageLogger {
  const filter = new RepeatFilter();
  return (level, { botId, stage, error }, message) => {
    const safe = safeError(error);
    const repeats = filter.hit(`${stage}:${botId ?? ""}:${safe.message}`, now());
    if (repeats === undefined) return;
    log[level](
      {
        ...(botId !== undefined ? { botId } : {}),
        stage,
        error: safe,
        ...(repeats > 0 ? { repeats } : {}),
      },
      message,
    );
  };
}
