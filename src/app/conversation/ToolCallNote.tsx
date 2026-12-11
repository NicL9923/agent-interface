import { Icon } from "../../components/Icon";
import type { ToolCallDetails } from "./tool-call-details";

const notes = {
  loading: "Loading the full details…",
  offline: "You're offline, so this is a preview. The full details load when you reconnect.",
  gone: "The full details are no longer available. This is a preview.",
  failed: "Couldn't load the full details. This is a preview.",
};

/** What an open tool call that arrived as a preview is waiting for, with a retry when its read failed. */
export function ToolCallNote({ details }: { details: ToolCallDetails }) {
  if (!("retry" in details)) return null;
  const { state, retry } = details;
  return (
    <p
      className={`tool-call-note tool-call-note-${state} my-2 flex flex-wrap items-center gap-2 text-xs text-muted-text`}
      role={state === "loading" ? "status" : "alert"}
    >
      {state === "loading" && <Icon name="spinner" className="spin" size={14} />}
      <span>{notes[state]}</span>
      {(state === "failed" || state === "offline") && (
        <button
          type="button"
          className="rounded-full px-2.5 py-1 text-xs text-ink underline-offset-2 hover:underline coarse:min-h-[44px]"
          onClick={retry}
        >
          Try again
        </button>
      )}
    </p>
  );
}
