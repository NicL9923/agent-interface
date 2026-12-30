import { memo, useId, useState } from "react";
import { request } from "../client-api";
import { cn } from "../lib/utils";
import { markdownPlain } from "../shared/plain-text";
import { routeUrl } from "../shared/api";
import { failedRoomsText, runStatusLabel, runTone, type RoutineRun } from "../shared/routine-runs";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { Icon } from "./Icon";
import { MessageMarkdown } from "./MessageMarkdown";
import { When } from "./When";

/** Whether the status word shows beside the name, because the run needs a look. */
const flagged = (run: RoutineRun) =>
  run.status === "skipped" ||
  run.status === "missed" ||
  run.status === "failed" ||
  run.status === "running" ||
  runTone(run) === "warning";

const toneColor: Record<string, string> = {
  succeeded: "[--run-color:var(--accent)]",
  failed: "[--run-color:var(--danger)]",
  warning: "[--run-color:var(--attention)]",
  missed: "[--run-color:var(--attention)]",
  running: "[--run-color:var(--attention)]",
};

/**
 * One routine run in the conversation, collapsed by default: a status dot, the routine's name,
 * when it ran and a line of its output. Opened, it reads the run's output and offers Save output,
 * All results and hiding this routine's runs from the chat.
 */
export const RoutineRunCard = memo(function RoutineRunCard({
  run,
  botId,
  onResults,
  onHide,
}: {
  run: RoutineRun;
  botId: string;
  onResults: (routineId: string, resultId: string) => void;
  onHide: (routineId: string, routineName: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const body = useId();
  const status = runStatusLabel(run);
  const tone = runTone(run);
  const at = run.startedAt ?? run.finishedAt!;
  const params = { botId, routineId: run.routineId, resultId: run.id };
  // Read only once opened; a running run reads again when it finishes.
  const output = useResource(
    open ? routeUrl("GET /bots/:botId/routines/:routineId/results/:resultId", params) : null,
    {
      load: (_, signal) =>
        request("GET /bots/:botId/routines/:routineId/results/:resultId", { params, signal }),
      deps: [run.status, run.finishedAt],
    },
  );
  const save = useAction();
  const didNotRun = run.status === "skipped" || run.status === "missed";
  const roomsFailed = failedRoomsText(run);
  const rawPreview = (
    didNotRun
      ? run.skipReason
      : run.status === "failed"
        ? run.error || run.preview
        : roomsFailed || run.preview
  )?.trim();
  const preview = rawPreview && markdownPlain(rawPreview);
  const dotClass = cn(
    "run-dot inline-block flex-none rounded-full bg-[var(--run-color)]",
    (tone === "unknown" || tone === "running") &&
      "bg-none shadow-[inset_0_0_0_2px_var(--run-color)]",
    tone === "running" && "motion-safe:animate-[run-pulse_1.6s_ease-in-out_infinite]",
  );
  const actionBtn =
    "inline-flex min-h-9 cursor-pointer items-center gap-1.5 rounded-[10px] border border-line bg-surface px-3 py-1.5 [font:inherit] text-[0.8125rem] text-ink hover:enabled:bg-rail focus-visible:outline-[3px] focus-visible:outline-brand focus-visible:outline-offset-2 disabled:cursor-default disabled:opacity-55 coarse:min-h-[44px] max-[640px]:min-h-[44px]";
  return (
    <article
      className={cn(
        `routine-run run-${tone} m-0 mb-7 rounded-[14px] border border-line bg-raised text-ink [--run-color:var(--muted)]`,
        toneColor[tone],
        open && "open",
      )}
      data-place-id={`run:${run.routineId}:${run.id}`}
      data-run-id={run.id}
    >
      <button
        type="button"
        className={cn(
          "routine-run-summary grid min-h-[44px] w-full cursor-pointer grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-3 rounded-[13px] border-0 bg-none px-3.5 py-[11px] text-left [font:inherit] text-inherit hover:enabled:bg-[color-mix(in_srgb,var(--rail)_55%,transparent)] focus-visible:outline-[3px] focus-visible:outline-brand focus-visible:outline-offset-2",
          open && "rounded-b-none",
        )}
        aria-expanded={open}
        aria-controls={body}
        onClick={() => setOpen((value) => !value)}
      >
        {tone === "succeeded" ? (
          <Icon name="check" size={16} className="run-success mt-0.5 text-[var(--run-color)]" />
        ) : (
          <span className={cn(dotClass, "mt-[5px] h-2.5 w-2.5")} aria-hidden="true" />
        )}
        <span className="routine-run-heading grid min-w-0 gap-0.5">
          <span className="routine-run-name text-sm font-[650] [overflow-wrap:anywhere]">
            {run.routineName}
          </span>
          <span className="routine-run-meta flex flex-wrap gap-x-2.5 gap-y-1 text-xs text-message-meta">
            {!open && (
              <span
                className={
                  flagged(run) ? "routine-run-state font-[650] text-[var(--run-color)]" : "sr-only"
                }
              >
                {status}
              </span>
            )}
            <When value={at} inline />
          </span>
          {!open && preview && (
            <span className="routine-run-preview line-clamp-2 [overflow-wrap:anywhere] text-[0.8125rem] text-muted-text">
              {preview}
            </span>
          )}
        </span>
        <span
          className={cn(
            "routine-run-chevron mt-[7px] mr-1 ml-1 h-[7px] w-[7px] -rotate-45 border-r-[1.6px] border-b-[1.6px] border-muted-text transition-transform duration-160 ease-out motion-reduce:transition-none",
            open && "-translate-y-0.5 rotate-45",
          )}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div
          className="routine-run-body grid gap-3 pt-1 pr-3.5 pb-3.5 pl-9 coarse:pl-3.5 max-[640px]:pl-3.5"
          id={body}
        >
          <dl className="routine-run-facts m-0 flex flex-wrap gap-x-5 gap-y-1 text-xs text-message-meta [&>div]:flex [&>div]:items-baseline [&>div]:gap-1.5 [&_dt]:font-[650] [&_dd]:m-0 [&_dd]:inline-flex [&_dd]:items-baseline [&_dd]:gap-1.5">
            <div>
              <dt>Status</dt>
              <dd>
                <span className={cn(dotClass, "m-0 h-2 w-2 self-center")} aria-hidden="true" />
                {status}
              </dd>
            </div>
            {run.startedAt && (
              <div>
                <dt>Started</dt>
                <dd>
                  <When value={run.startedAt} />
                </dd>
              </div>
            )}
            {run.finishedAt && run.status !== "running" && (
              <div>
                <dt>Finished</dt>
                <dd>
                  <When
                    value={run.finishedAt}
                    {...(run.startedAt !== undefined ? { from: run.startedAt } : {})}
                  />
                </dd>
              </div>
            )}
          </dl>
          {roomsFailed && (
            <p className="routine-run-note m-0 text-[0.8125rem] text-muted-text [overflow-wrap:anywhere]">
              {roomsFailed}
            </p>
          )}
          {didNotRun && (
            <p className="routine-run-note text-sm text-muted-text">
              {run.skipReason}{" "}
              {run.nextRunAt && (
                <>
                  Next run <When value={run.nextRunAt} inline relative={false} />.
                </>
              )}
            </p>
          )}
          {run.status === "failed" && run.error && (
            <p className="routine-run-error m-0 whitespace-pre-wrap text-[0.8125rem] text-danger [overflow-wrap:anywhere]">
              {run.error}
            </p>
          )}
          {run.deliveryFailed && (
            <p className="routine-run-note m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-text">
              WildBots couldn't deliver this output where the routine sends it.
            </p>
          )}
          {output.error ? (
            <p
              className="routine-run-note m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-text"
              role="alert"
            >
              {output.error}
            </p>
          ) : !output.data ? (
            <p
              className="routine-run-note m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-text"
              role="status"
            >
              <Icon name="spinner" className="spin" size={14} /> Loading output…
            </p>
          ) : (
            <div className="routine-run-output grid min-w-0 gap-3">
              {output.data.previewOnly && (
                <p className="routine-run-note m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-text">
                  Only a preview was captured for this script run. The full output stays in the
                  server cron output files.
                </p>
              )}
              {!output.data.messages.length && (
                <p className="routine-run-note m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-text">
                  No output was saved for this run.
                </p>
              )}
              {output.data.messages.map((message) => (
                <div
                  key={message.id}
                  className="routine-run-message min-w-0 [overflow-wrap:anywhere] [&_.file-link]:mt-2"
                >
                  <MessageMarkdown text={message.text} />
                  {message.files?.map((file) => (
                    <a
                      className="file-link"
                      key={file.id}
                      href={file.url || `/api/files/${encodeURIComponent(file.id)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <span>
                        <Icon name="file" size={16} /> {file.name}
                      </span>
                    </a>
                  ))}
                </div>
              ))}
            </div>
          )}
          {(save.error || save.notice) && (
            <p
              className={
                save.error
                  ? "routine-run-error m-0 whitespace-pre-wrap text-[0.8125rem] text-danger [overflow-wrap:anywhere]"
                  : "routine-run-note m-0 flex items-center gap-1.5 text-[0.8125rem] text-muted-text"
              }
              role="status"
            >
              {save.error || save.notice}
            </p>
          )}
          <div className="routine-run-actions flex flex-wrap gap-2">
            <button
              type="button"
              className={actionBtn}
              disabled={!output.data || save.busy}
              onClick={() =>
                void save.run(
                  () =>
                    request("POST /saved", {
                      body: {
                        kind: "routine",
                        botId,
                        routineId: run.routineId,
                        resultId: run.id,
                        title: run.routineName.slice(0, 120),
                      },
                    }),
                  { success: "Saved to your saved items." },
                )
              }
            >
              <Icon
                name={save.busy ? "spinner" : "bookmark"}
                className={save.busy ? "spin" : undefined}
                size={16}
              />
              Save output
            </button>
            <button
              type="button"
              className={actionBtn}
              onClick={() => onResults(run.routineId, run.id)}
            >
              <Icon name="external" size={16} />
              All results
            </button>
            <button
              type="button"
              className={actionBtn}
              onClick={() => onHide(run.routineId, run.routineName)}
            >
              Hide this routine in chat
            </button>
          </div>
        </div>
      )}
    </article>
  );
});
