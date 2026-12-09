import { useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
import type { SavedItem } from "../shared/discovery";
import type { Message } from "../shared/types";
import { request as apiRequest } from "../client-api";
import { useResource } from "./use-resource";
import { useStableCallback } from "./use-stable-callback";

export interface SavedReplies {
  /** Saved items in the open conversation, mapping messageId -> savedItemId. */
  items: ReadonlyMap<string, string>;
  /** Message IDs currently saving or unsaving. */
  busy: ReadonlySet<string>;
  /** Saves an unsaved reply or removes a saved reply in place. */
  toggle: (message: Pick<Message, "id" | "text">) => void;
}

const EMPTY_ITEMS: ReadonlyMap<string, string> = new Map();
const EMPTY_BUSY: ReadonlySet<string> = new Set();

/**
 * Hydrates saved/bookmarked replies for the open `botId` + `sessionId` and toggles Save / Unsave
 * in place. Keyed to the active session so switching chats never leaks saved state across sessions.
 */
export function useSavedItems(
  botId: string,
  sessionId: string | undefined,
  disabled: boolean,
  announce: (text: string) => void,
): SavedReplies {
  const scope = sessionId ? `${botId}\u0000${sessionId}` : null;
  const resource = useResource<SavedItem[]>(scope ? `saved:${scope}` : null, {
    enabled: !disabled,
    load: (_, signal) => apiRequest("GET /saved", { signal }),
  });

  const [busyState, setBusyState] = useState<{
    scope: string | null;
    ids: ReadonlySet<string>;
  }>({ scope, ids: EMPTY_BUSY });
  const busy = busyState.scope === scope ? busyState.ids : EMPTY_BUSY;
  const inFlight = useRef(new Set<string>());
  const scopeRef = useRef(scope);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    inFlight.current.clear();
  }, [scope]);

  const items = useMemo<ReadonlyMap<string, string>>(() => {
    if (!sessionId || !Array.isArray(resource.data)) return EMPTY_ITEMS;
    const map = new Map<string, string>();
    for (const item of resource.data) {
      if (
        item.kind === "session" &&
        item.botId === botId &&
        item.sessionId === sessionId &&
        item.messageId
      ) {
        map.set(item.messageId, item.id);
      }
    }
    return map.size ? map : EMPTY_ITEMS;
  }, [resource.data, botId, sessionId]);

  const itemsRef = useRef(items);
  useInsertionEffect(() => {
    scopeRef.current = scope;
    itemsRef.current = items;
  });

  const toggle = useStableCallback((message: Pick<Message, "id" | "text">) => {
    if (!sessionId || !scope || disabled || inFlight.current.has(message.id)) return;
    const runScope = scope;
    const existingId = itemsRef.current.get(message.id);
    inFlight.current.add(message.id);
    setBusyState({ scope: runScope, ids: new Set(inFlight.current) });

    void (async () => {
      try {
        if (existingId) {
          await apiRequest("DELETE /saved/:id", { params: { id: existingId } });
          if (!mounted.current || scopeRef.current !== runScope) return;
          resource.setData((previous) =>
            Array.isArray(previous) ? previous.filter((entry) => entry.id !== existingId) : [],
          );
          announce("Removed from saved items.");
        } else {
          // The Markdown parser that titles a reply loads only when someone saves one.
          const title = (await import("../shared/plain-text")).replyTitle(message.text);
          const created = await apiRequest("POST /saved", {
            body: {
              kind: "session",
              botId,
              sessionId,
              messageId: message.id,
              title,
            },
          });
          if (!mounted.current || scopeRef.current !== runScope) return;
          const entry: SavedItem = {
            id: created?.id || message.id,
            botId: created?.botId || botId,
            kind: "session",
            sessionId: created?.sessionId || sessionId,
            messageId: created?.messageId || message.id,
            title: created?.title || title,
            createdAt: created?.createdAt || "",
          };
          resource.setData((previous) => {
            const list = Array.isArray(previous)
              ? previous.filter(
                  (item) =>
                    !(
                      item.kind === "session" &&
                      item.botId === botId &&
                      item.sessionId === sessionId &&
                      item.messageId === message.id
                    ),
                )
              : [];
            return [...list, entry];
          });
          announce("Reply saved. Find it in Search under Saved items.");
        }
      } catch (cause) {
        if (!mounted.current || scopeRef.current !== runScope) return;
        const reason = cause instanceof Error ? cause.message : "";
        announce(
          existingId
            ? `Couldn't remove this reply.${reason ? ` ${reason}` : ""}`
            : `Couldn't save this reply.${reason ? ` ${reason}` : ""}`,
        );
      } finally {
        inFlight.current.delete(message.id);
        if (mounted.current && scopeRef.current === runScope) {
          setBusyState({
            scope: runScope,
            ids: inFlight.current.size ? new Set(inFlight.current) : EMPTY_BUSY,
          });
        }
      }
    })();
  });

  return useMemo(() => ({ items, busy, toggle }), [items, busy, toggle]);
}
