import { useEffect, useId, useInsertionEffect, useRef, useState } from "react";
import { ApiError, pollWhileVisible, request } from "../client-api";
import type { RoutinePreview, RoutineRunReceipt } from "../shared/experience";
import type { Routine } from "../shared/types";
import { routineTrialKey } from "../app/storage";
import { useStableCallback } from "../app/use-stable-callback";
import { When } from "./When";
import { FormMessage } from "./ui/form-message";
function runTime(instant: string, timezone: string) {
  try {
    return new Date(instant).toLocaleString(undefined, { timeZone: timezone });
  } catch {
    return `${new Date(instant).toLocaleString(undefined, { timeZone: "UTC" })} UTC`;
  }
}

export const schedulePreviewKey = ({
  schedule,
  timezone,
}: Pick<Routine, "schedule" | "timezone">) => JSON.stringify([schedule, timezone?.trim() || ""]);

export function RoutineSchedulePreview({
  botId,
  schedule,
  timezone,
  autoPreview = false,
  onReady,
}: {
  botId: string;
  schedule: string;
  timezone?: string | null;
  autoPreview?: boolean;
  onReady?: (key: string) => void;
}) {
  const [preview, setPreview] = useState<RoutinePreview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const key = schedulePreviewKey({ schedule, timezone });
  const current = useRef({ botId, key });
  const onReadyRef = useRef(onReady);
  useInsertionEffect(() => {
    current.current = { botId, key };
    onReadyRef.current = onReady;
  });
  const [requested, setRequested] = useState("");
  const load = useStableCallback(async () => {
    if (!schedule.trim()) return;
    const input = { botId, schedule, ...(timezone?.trim() && { timezone: timezone.trim() }) };
    const matches = () => current.current.botId === botId && current.current.key === key;
    setPreview(null);
    setBusy(true);
    setError("");
    setRequested(key);
    try {
      const result = await request("POST /routines/preview", { body: input });
      if (!matches()) return;
      setPreview(result);
      onReadyRef.current?.(key);
    } catch (e) {
      if (matches()) setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  });
  useEffect(() => {
    if (!autoPreview || !schedule.trim()) return;
    const timer = setTimeout(() => {
      void load();
    }, 450);
    return () => clearTimeout(timer);
  }, [autoPreview, botId, schedule, key, load]);
  const visible = preview && requested === key && preview.botId === botId;
  return (
    <div className="routine-preview-control [.routine-enhancement-actions>&]:contents [.routine-enhancement-actions_&>:not(button)]:order-1 [.routine-enhancement-actions_&>:not(button)]:basis-full">
      <button type="button" disabled={busy || !schedule.trim()} onClick={() => void load()}>
        {busy ? "Checking schedule..." : "Preview schedule"}
      </button>
      {visible && (
        <div className="routine-preview my-3 border-l-[3px] border-brand px-3.5 py-2.5 [&_ol]:pl-5 [&_small]:text-muted-text">
          <strong>{preview.kind === "once" ? "Scheduled run" : "Next runs"}</strong>
          <p>
            {timezone ? "Routine timezone" : "Server timezone"}: {preview.timezone}
          </p>
          <ol>
            {preview.nextRuns.map((instant) => (
              <li key={instant}>{runTime(instant, preview.timezone)}</li>
            ))}
          </ol>
        </div>
      )}
      {error && requested === key && <FormMessage tone="error">{error}</FormMessage>}
    </div>
  );
}

export function RoutineEnhancements({
  routine,
  userId,
  disabled,
  onOpenResults,
}: {
  routine: Routine;
  userId: string;
  disabled?: boolean;
  onOpenResults?: () => void;
}) {
  const key = routineTrialKey(userId, routine.id);
  const trialHintId = useId();
  const retryHintId = useId();
  const [requestId, setRequestId] = useState(() => {
    try {
      return localStorage.getItem(key) || "";
    } catch {
      return "";
    }
  });
  const [receipt, setReceipt] = useState<RoutineRunReceipt | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [missing, setMissing] = useState(false);
  const checking = useRef(false);

  const canStart =
    !requestId ||
    receipt?.status === "completed" ||
    receipt?.status === "failed" ||
    receipt?.status === "skipped" ||
    (receipt?.status === "uncertain" && receipt.ownerStatus === "unknown");
  const check = useStableCallback(async (id: string) => {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    setError("");
    try {
      setReceipt(
        await request("GET /routines/:id/runs/:requestId", {
          params: { id: routine.id, requestId: id },
        }),
      );
      setMissing(false);
    } catch (e) {
      setError((e as Error).message);
      setMissing(e instanceof ApiError && e.status === 404);
    } finally {
      checking.current = false;
      setBusy(false);
    }
  });
  const receiptRef = useRef(receipt);
  const busyRef = useRef(busy);
  useInsertionEffect(() => {
    receiptRef.current = receipt;
    busyRef.current = busy;
  });
  useEffect(() => {
    if (requestId && !receiptRef.current && !busyRef.current) void check(requestId);
  }, [requestId, check]);
  useEffect(() => {
    if (receipt?.status !== "accepted" || !requestId || disabled) return;
    return pollWhileVisible(() => void check(requestId), 5000);
  }, [receipt?.status, requestId, disabled, check]);
  async function start(retryId?: string) {
    const id = retryId || crypto.randomUUID();
    try {
      localStorage.setItem(key, id);
    } catch {
      setError(
        "This browser cannot save a run receipt. Allow local storage before trying a routine.",
      );
      return;
    }
    setRequestId(id);
    setReceipt(null);
    setBusy(true);
    setError("");
    setMissing(false);
    try {
      setReceipt(
        await request("POST /routines/:id/run", {
          params: { id: routine.id },
          body: { requestId: id },
        }),
      );
    } catch (e) {
      setError(`${(e as Error).message} Check this run's status before starting another.`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="routine-enhancements [&_button]:min-h-[44px]">
      <div className="routine-enhancement-actions flex flex-wrap items-start gap-2.5">
        {canStart ? (
          <button
            type="button"
            aria-describedby={trialHintId}
            disabled={busy || disabled}
            onClick={() => void start()}
          >
            {busy ? "Starting..." : "Try once"}
          </button>
        ) : (
          <button
            type="button"
            aria-describedby={trialHintId}
            disabled={busy || disabled}
            onClick={() => void check(requestId)}
          >
            {busy ? "Checking..." : "Check run status"}
          </button>
        )}
        {missing && (
          <button
            type="button"
            aria-describedby={retryHintId}
            disabled={busy || disabled}
            onClick={() => void start(requestId)}
          >
            Retry the same request
          </button>
        )}
        <RoutineSchedulePreview
          botId={routine.botId}
          schedule={routine.schedule}
          timezone={routine.timezone}
        />
        {onOpenResults ? (
          <button type="button" onClick={onOpenResults}>
            View results
          </button>
        ) : (
          <a
            href={`/?bot=${encodeURIComponent(routine.botId)}&routine=${encodeURIComponent(routine.id)}`}
          >
            View results
          </a>
        )}
      </div>
      <p
        id={trialHintId}
        className="routine-trial-note mt-2.5 mb-0 text-sm leading-[1.6] text-muted-text"
      >
        {canStart
          ? "Try once runs this routine now. WildBots may move the next run or finish a one-time routine. Paused recurring routines stay paused."
          : "Check the saved run's status before starting another. Checking does not run it again."}
      </p>
      {missing && (
        <p
          id={retryHintId}
          className="routine-trial-note mt-2.5 mb-0 text-sm leading-[1.6] text-muted-text"
        >
          Retry sends the saved request again and may run this routine. It uses the same request ID.
        </p>
      )}
      {receipt && (
        <p
          className="routine-run-status my-3 border-l-[3px] border-brand px-3.5 py-2.5"
          role="status"
        >
          {receipt.status === "accepted"
            ? "Trial run started. WildBots will finish it even if you close this screen."
            : receipt.status === "completed"
              ? "Trial run completed."
              : receipt.status === "skipped"
                ? "Trial run skipped."
                : receipt.status === "failed"
                  ? "Trial run failed."
                  : "The run's outcome is unknown. Review its result before starting another."}
          {receipt.message && ` ${receipt.message}`}
          {receipt.nextRunAt && (
            <>
              {" "}
              Next run <When value={receipt.nextRunAt} inline relative={false} />.
            </>
          )}
        </p>
      )}
      {error && <FormMessage tone="error">{error}</FormMessage>}
    </div>
  );
}
