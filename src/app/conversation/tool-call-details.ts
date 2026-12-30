import { ApiError, request, responseScope } from "../../client-api";
import { routeUrl } from "../../shared/api";
import type { ToolCall } from "../../shared/types";
import { savedRowId } from "../transcript-window";
import { useResource } from "../use-resource";

/**
 * Settled tool calls a conversation read sent as previews (`ToolCall.compacted`), read whole the first time someone
 * opens one and kept for the rest of the session, so opening it again reads nothing. Keyed by assistant, message
 * and call, since a provider may reuse a call ID across turns. A failed read is forgotten, so opening it again retries.
 */
const whole = new Map<string, ToolCall>();
const reading = new Map<string, Promise<ToolCall>>();
// Calls read for one account never answer for the next.
let scope = responseScope();
function current() {
  if (scope === responseScope()) return;
  scope = responseScope();
  whole.clear();
  reading.clear();
}
const key = (botId: string, messageId: string, callId: string) =>
  `${botId}\n${messageId}\n${callId}`;
// A call read by its ID alone is not kept: a later turn may reuse the ID.

/** The call already read whole this session, if any. */
export function knownToolCall(botId: string, messageId: string, callId: string) {
  current();
  return savedRowId(messageId) === undefined ? undefined : whole.get(key(botId, messageId, callId));
}

/** Reads one call whole, once per session; callers opening it at the same time share the read. */
export function readToolCall(botId: string, messageId: string, callId: string): Promise<ToolCall> {
  current();
  const id = key(botId, messageId, callId);
  const known = whole.get(id);
  if (known) return Promise.resolve(known);
  const pending = reading.get(id);
  if (pending) return pending;
  const made = scope;
  const saved = savedRowId(messageId);
  const read = request("GET /bots/:id/tool-calls/:callId", {
    params: { id: botId, callId },
    query: saved !== undefined ? { messageId: saved } : {},
  }).then((call) => {
    if (saved !== undefined && made === responseScope()) whole.set(id, call);
    return call;
  });
  reading.set(id, read);
  void read
    .catch(() => {})
    .finally(() => {
      if (reading.get(id) === read) reading.delete(id);
    });
  return read;
}

type Missing = "loading" | "offline" | "gone" | "failed";
/**
 * `whole` once the call is all there, `preview` while it is closed, and while it is open, whether its read is still
 * on the way, or failed because the device is offline, the conversation no longer holds it, or for another reason.
 */
export type ToolCallDetails =
  | { state: "whole" | "preview"; call: ToolCall }
  | { state: Missing; call: ToolCall; retry: () => void };

/**
 * The call to show: as the read sent it, or, once `open` and while it is a preview, the call read whole. Without
 * `botId`, as for a search result, the preview is all there is. A read that failed tries again when the device comes
 * back online or the window regains focus.
 */
export function useToolCallDetails(
  call: ToolCall,
  open: boolean,
  botId: string | undefined,
  messageId: string | undefined,
): ToolCallDetails {
  const wanted = !!(call.compacted && botId && messageId);
  const known =
    call.compacted && botId && messageId ? knownToolCall(botId, messageId, call.id) : undefined;
  const path =
    call.compacted && botId && messageId && open && !known
      ? routeUrl(
          "GET /bots/:id/tool-calls/:callId",
          { id: botId, callId: call.id },
          (() => {
            const saved = savedRowId(messageId);
            return saved !== undefined ? { messageId: saved } : {};
          })(),
        )
      : null;
  const offline = () => typeof navigator !== "undefined" && navigator.onLine === false;
  // The shared read is not aborted with the view: it fills the session's copy for the next opening.
  const read = useResource<ToolCall>(path, {
    wake: true,
    enabled: (data) => data === null,
    skip: () => (offline() ? "offline" : undefined),
    load: () => readToolCall(botId!, messageId!, call.id),
    errorMessage: (cause): Missing =>
      cause instanceof ApiError && cause.status === 404 ? "gone" : offline() ? "offline" : "failed",
  });
  if (!wanted) return { state: "whole", call };
  const loaded = known ?? read.data;
  if (loaded) return { state: "whole", call: loaded };
  if (!open) return { state: "preview", call };
  return {
    state: read.error && !read.loading ? (read.error as Missing) : "loading",
    call,
    retry: () => void read.reload(),
  };
}
