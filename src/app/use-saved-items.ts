import { useEffect, useInsertionEffect, useMemo, useRef, useState } from "react";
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
  const chat = useMemo(() => ({ scope, inFlight: new Set<string>() }), [scope]);
  const revision = useRef(0);
  const [changes, setChanges] = useState(
    () => new Map<string, { id: string | null; revision: number }>(),
  );
  const resource = useResource(scope ? `saved:${scope}` : null, {
    enabled: !disabled,
    wake: true,
    load: async (_, signal) => {
      const startedAt = revision.current;
      const rows = await apiRequest("GET /bots/:botId/history/:sessionId/saved", {
        params: { botId, sessionId: sessionId! },
        signal,
      });
      return { revision: startedAt, rows };
    },
  });
  // A read can already be in flight when a write succeeds. Only a read started
  // after the write can supersede that change.
  function confirm(messageId: string, id: string | null) {
    const confirmedAt = ++revision.current;
    setChanges((previous) => new Map(previous).set(messageId, { id, revision: confirmedAt }));
  }

  const [busyState, setBusyState] = useState<{
    scope: string | null;
    ids: ReadonlySet<string>;
  }>({ scope, ids: EMPTY_BUSY });
  const busy = busyState.scope === scope ? busyState.ids : EMPTY_BUSY;
  const scopeRef = useRef(chat);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (busyState.scope !== scope) {
    setChanges(new Map());
    setBusyState({ scope, ids: EMPTY_BUSY });
  }

  const items = useMemo<ReadonlyMap<string, string>>(() => {
    const map = new Map<string, string>();
    for (const row of resource.data?.rows ?? []) map.set(row.messageId, row.id);
    for (const [messageId, change] of changes) {
      if (change.revision <= (resource.data?.revision ?? 0)) continue;
      if (change.id === null) map.delete(messageId);
      else map.set(messageId, change.id);
    }
    return map.size ? map : EMPTY_ITEMS;
  }, [resource.data, changes]);

  const itemsRef = useRef(items);
  useInsertionEffect(() => {
    scopeRef.current = chat;
    itemsRef.current = items;
  });

  const toggle = useStableCallback((message: Pick<Message, "id" | "text">) => {
    if (!sessionId || !scope || disabled || chat.inFlight.has(message.id)) return;
    const runScope = scope;
    const existingId = itemsRef.current.get(message.id);
    chat.inFlight.add(message.id);
    setBusyState({ scope: runScope, ids: new Set(chat.inFlight) });

    void (async () => {
      try {
        if (existingId) {
          await apiRequest("DELETE /saved/:id", { params: { id: existingId } });
          if (!mounted.current || scopeRef.current !== chat) return;
          confirm(message.id, null);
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
          if (!mounted.current || scopeRef.current !== chat) return;
          confirm(message.id, created.id);
          announce("Reply saved. Find it in Search under Saved items.");
        }
      } catch (cause) {
        if (!mounted.current || scopeRef.current !== chat) return;
        const reason = cause instanceof Error ? cause.message : "";
        announce(
          existingId
            ? `Couldn't remove this reply.${reason ? ` ${reason}` : ""}`
            : `Couldn't save this reply.${reason ? ` ${reason}` : ""}`,
        );
      } finally {
        chat.inFlight.delete(message.id);
        if (mounted.current && scopeRef.current === chat) {
          setBusyState({
            scope: runScope,
            ids: chat.inFlight.size ? new Set(chat.inFlight) : EMPTY_BUSY,
          });
        }
      }
    })();
  });

  return useMemo(() => ({ items, busy, toggle }), [items, busy, toggle]);
}
