import { routeUrl } from "../shared/api";
import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { CloseButton } from "./ui/close-button";
import { NativeSelect } from "./ui/native-select";
import { useState } from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import { FormMessage } from "./ui/form-message";
import { MessageMarkdown } from "./MessageMarkdown";
import { formatWhen } from "../time";
import { failedRoomsText } from "../shared/routine-runs";
import { useMinute } from "./When";

export function RoutineResults({
  botId,
  routineId,
  resultId,
  onClose,
}: {
  botId: string;
  routineId: string;
  resultId?: string;
  onClose: () => void;
}) {
  useMinute();
  const [selected, setSelected] = useState(resultId || "");
  const params = { botId, routineId };
  const routines = useResource(routeUrl("GET /routines", {}), {
    load: (_, signal) => request("GET /routines", { signal }),
  });
  const routineName = routines.data?.find(
    (routine) => routine.id === routineId && routine.botId === botId,
  )?.name;
  const path = routeUrl("GET /bots/:botId/routines/:routineId/results", params);
  const list = useResource(path, {
    load: (_, signal) =>
      request("GET /bots/:botId/routines/:routineId/results", { params, signal }),
    onData: (value) =>
      setSelected((current) =>
        current && (current === resultId || value.some((run) => run.id === current))
          ? current
          : value[0]?.id || "",
      ),
  });
  const output = useResource(
    selected
      ? routeUrl("GET /bots/:botId/routines/:routineId/results/:resultId", {
          ...params,
          resultId: selected,
        })
      : null,
    {
      load: (_, signal) =>
        request("GET /bots/:botId/routines/:routineId/results/:resultId", {
          params: { ...params, resultId: selected },
          signal,
        }),
    },
  );
  const save = useAction();
  const runs = list.data || [];
  const selectedRun = runs.find((row) => row.id === selected);
  const loading = list.loading;
  const error = save.error || list.error || output.error;
  const refresh = () => {
    void list.reload();
    void output.reload();
  };
  return (
    <Dialog
      className="routine-results-dialog max-h-[85dvh] w-[min(760px,calc(100vw-32px))] overflow-auto rounded-2xl border border-line bg-surface p-6 text-ink backdrop:bg-black/55 [&_label]:mt-4 [&>p.muted]:mt-2 [&>p.muted]:mb-[18px] [&>p.muted]:text-sm [&>p.muted]:leading-[1.6]"
      aria-labelledby="routine-results-title"
      onCancel={onClose}
    >
      <div className="panel-header flex items-start gap-3">
        <CloseButton label="Close routine results" onClick={onClose} />
        <h2
          id="routine-results-title"
          className="m-0 min-w-0 text-xl leading-[1.4] [overflow-wrap:anywhere]"
        >
          {routineName ? `${routineName} results` : "Routine results"}
        </h2>
      </div>
      <p className="muted">Recent scheduled and manual runs saved by WildBots.</p>
      {error && <FormMessage tone="error">{error}</FormMessage>}
      {save.notice && <FormMessage tone="notice">{save.notice}</FormMessage>}
      {loading && <p role="status">Loading routine history…</p>}
      {!loading && !runs.length && !error && (
        <p>No saved runs yet. Run the routine or return after its next scheduled run.</p>
      )}
      <div className="routine-results-toolbar flex flex-wrap items-end gap-3 [&_label]:m-0 [&_label]:min-w-[180px] [&_label]:flex-1 [&>button]:min-h-[44px]">
        {!!runs.length && (
          <label>
            Run
            <NativeSelect value={selected} onChange={(event) => setSelected(event.target.value)}>
              {selected && !runs.some((run) => run.id === selected) && (
                <option key={selected} value={selected}>
                  Saved run
                </option>
              )}
              {runs.map((run) => (
                <option key={run.id} value={run.id}>
                  {(run.startedAt && formatWhen(run.startedAt)) || run.title}
                </option>
              ))}
            </NativeSelect>
          </label>
        )}
        <Button type="button" disabled={loading} onClick={refresh}>
          Refresh results
        </Button>
      </div>
      {selectedRun && failedRoomsText(selectedRun) && (
        <p role="status">{failedRoomsText(selectedRun)}</p>
      )}
      {(selectedRun?.status === "skipped" || selectedRun?.status === "missed") && (
        <p role="status">
          {selectedRun.status === "missed" ? "Didn't run." : "Skipped."} {selectedRun.skipReason}{" "}
          {selectedRun.nextRunAt && (
            <>Next run {formatWhen(selectedRun.nextRunAt, { inline: true, relative: false })}.</>
          )}
        </p>
      )}
      {selected && !output.data && !error && <p role="status">Loading output…</p>}
      {output.data && (
        <div className="routine-output mt-5 [overflow-wrap:anywhere] [&>article+article]:mt-5 [&>article+article]:border-t [&>article+article]:border-line [&>article+article]:pt-5">
          <div className="routine-output-actions mb-5 [&>button]:min-h-[44px]">
            <Button
              disabled={save.busy}
              onClick={() =>
                void save.run(
                  () =>
                    request("POST /saved", {
                      body: {
                        kind: "routine",
                        botId,
                        routineId,
                        resultId: selected,
                        title: (
                          runs.find((run) => run.id === selected)?.title || "Routine output"
                        ).slice(0, 120),
                      },
                    }),
                  { success: "Saved to your saved items." },
                )
              }
            >
              Save output
            </Button>
          </div>
          {output.data.previewOnly && (
            <p className="capability-note">
              Only a preview was captured for this script run. Its full output is available in the
              server cron output files.
            </p>
          )}
          {!output.data.messages.length && <p>No assistant output was saved for this run.</p>}
          {output.data.messages.map((message) => (
            <article key={message.id}>
              <MessageMarkdown text={message.text} />
              {message.files?.map((file) => (
                <a
                  className="file-link"
                  key={file.id}
                  href={file.url || `/api/files/${encodeURIComponent(file.id)}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  {file.name}
                </a>
              ))}
            </article>
          ))}
        </div>
      )}
    </Dialog>
  );
}
