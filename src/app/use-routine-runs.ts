import { useMemo, useState } from "react";
import { useSavedMessages } from "./use-saved-messages";
import { request } from "../client-api";
import { routeUrl } from "../shared/api";
import type { Message } from "../shared/types";
import {
  deliveredRuns,
  runsInWindow,
  RUNS_POLL_MS,
  RUNS_RUNNING_POLL_MS,
  type RoutineRun,
} from "../shared/routine-runs";
import { useResource } from "./use-resource";

/**
 * The routine runs that belong in the loaded conversation, oldest first, without those a
 * scheduled delivery in it already shows. The list rereads every minute while the chat is on
 * screen, every 15 seconds while a run is going, when the window regains focus, and when a new
 * saved message arrives, as a routine delivery does.
 */
export function useRoutineRuns({
  botId,
  messages,
  complete,
  enabled,
  hiddenRoutines,
}: {
  botId: string;
  /** The conversation's saved messages, without any still drawn from this device. */
  messages: Message[] | undefined;
  /** The loaded history reaches the start of the conversation. */
  complete: boolean;
  enabled: boolean;
  /** IDs of this assistant's routines whose runs this person hid. */
  hiddenRoutines: readonly string[];
}): RoutineRun[] {
  // The saved rows only: a streamed delta replaces the list but not them, so the scan below waits for a saved message.
  const saved = useSavedMessages(messages);
  const lastSaved = saved?.at(-1)?.id;
  const [running, setRunning] = useState(false);
  const { oldest, query, path } = useMemo(() => {
    const oldest = complete ? undefined : saved?.find((message) => message.createdAt)?.createdAt;
    const query = complete || oldest === undefined ? undefined : { since: oldest };
    // Wait for a dated saved row before making a partial read. The URL also identifies the
    // window to useResource, so paging back cancels a pending read for the previous window.
    const path =
      enabled && saved && (complete || (oldest && Number.isFinite(Date.parse(oldest))))
        ? routeUrl("GET /bots/:botId/routine-runs", { botId }, query)
        : null;
    return { oldest, query, path };
  }, [botId, complete, enabled, saved]);
  const page = useResource(path, {
    load: (_, signal) =>
      request("GET /bots/:botId/routine-runs", {
        params: { botId },
        ...(query !== undefined ? { query } : {}),
        signal,
      }),
    onData: (value) => setRunning(value.runs.some((run) => run.status === "running")),
    wake: true,
    deps: [lastSaved],
    // While a run is going, a quicker reread shows it finish.
    pollMs: running ? RUNS_RUNNING_POLL_MS : RUNS_POLL_MS,
  });
  const hidden = hiddenRoutines.join("\n");
  return useMemo(() => {
    if (!saved || !page.data) return [];
    const skip = new Set(hidden.split("\n"));
    const shown = runsInWindow(page.data.runs, {
      ...(oldest !== undefined ? { oldest } : {}),
      complete,
      hidden: (routineId) => skip.has(routineId),
    });
    const delivered = deliveredRuns(shown, saved);
    return shown.filter((run) => !delivered.has(run.id));
  }, [saved, page.data, oldest, complete, hidden]);
}
