import { useEffect, useInsertionEffect, useRef, useState } from "react";
import { ApiError, openManagedStream, request } from "../client-api";
import { useResource } from "../app/use-resource";
import { GROUP_FALLBACK_POLL_MS, GROUPS_EVENT } from "../app/use-session";
import type { GroupEvent, GroupPage, GroupState } from "../shared/collaboration";

type RoomView = { roomId: string; state: GroupState; page: GroupPage; partialError?: string };

/** Maximum log pages read in one batch while opening a long room. */
const OPENING_PAGE_LIMIT = 5;

export interface GroupFeedBatch {
  previousCursor: number;
  incomingMessages: GroupEvent[];
  /** What the room itself said, such as an assistant that could not answer. */
  incomingNotices: string[];
  state: GroupState;
  hasMore: boolean;
  previousMore: boolean;
}

export interface UseGroupFeedOptions {
  onMessages?: (batch: GroupFeedBatch) => void;
  onGone?: () => void;
}

export interface GroupFeed {
  room: GroupState | null;
  events: GroupEvent[];
  more: boolean;
  loadMore: () => Promise<void>;
  reload: () => Promise<void>;
  error: string;
  gone: boolean;
  notice: string;
}

export function useGroupFeed(roomId: string, options: UseGroupFeedOptions = {}): GroupFeed {
  const [events, setEvents] = useState<GroupEvent[]>([]);
  const [more, setMore] = useState(false);
  const [notice, setNotice] = useState("");
  const [partialLoadError, setPartialLoadError] = useState("");
  // Another member made one of its assistants personal, so the group left this person's list.
  const [gone, setGone] = useState(false);
  // The room log is read from a cursor, so each check adds only newer events to what is shown.
  const cursor = useRef(0);
  const callbacks = useRef(options);
  useInsertionEffect(() => {
    callbacks.current = options;
  });

  // The event stream announces new room events and reloads on reconnect; this slow poll only covers a missed notice.
  const resource = useResource<RoomView>(
    roomId && !gone ? `/groups/${encodeURIComponent(roomId)}` : null,
    {
      pollMs: GROUP_FALLBACK_POLL_MS,
      load: async (_path, signal) => {
        const targetRoomId = roomId;
        const startCursor = cursor.current;
        const first = await request("GET /groups/:roomId/log", {
          params: { roomId: targetRoomId },
          query: { since: startCursor, state: "1" },
          signal,
        });
        let latestState = first.state;
        if (!latestState) throw new Error("Missing room state.");
        let combinedEvents = first.events;
        let latestCursor = first.cursor;
        let latestSeq = first.latest_seq;
        let hasMore = first.has_more;
        let partialError = "";
        if (startCursor === 0 && hasMore) {
          for (let pageCount = 1; pageCount < OPENING_PAGE_LIMIT && hasMore; pageCount++) {
            if (signal.aborted) break;
            try {
              const next = await request("GET /groups/:roomId/log", {
                params: { roomId: targetRoomId },
                query: { since: latestCursor, state: "1" },
                signal,
              });
              if (signal.aborted) break;
              if (next.state) latestState = next.state;
              combinedEvents = [...combinedEvents, ...next.events];
              const advanced = next.cursor > latestCursor;
              latestCursor = next.cursor;
              latestSeq = next.latest_seq;
              hasMore = next.has_more;
              if (!advanced) break;
            } catch (cause) {
              if (signal.aborted) throw cause;
              partialError =
                cause instanceof Error ? cause.message : "Could not load more messages.";
              hasMore = true;
              break;
            }
          }
        }
        return {
          roomId: targetRoomId,
          state: latestState,
          page: {
            events: combinedEvents,
            cursor: latestCursor,
            latest_seq: latestSeq,
            has_more: hasMore,
          },
          partialError,
        };
      },
      onData: ({ roomId: loadedRoomId, state: loadedState, page, partialError }) => {
        if (loadedRoomId !== roomId) return;
        setPartialLoadError(partialError ?? "");
        const previousCursor = cursor.current;
        const incomingMessages = page.events.filter(
          (event) =>
            event.seq > previousCursor && ["message.user", "message.member"].includes(event.kind),
        );
        callbacks.current.onMessages?.({
          previousCursor,
          incomingMessages,
          incomingNotices: page.events.flatMap((event) =>
            event.seq > previousCursor &&
            event.kind === "room.notice" &&
            typeof event.payload.text === "string" &&
            event.payload.text.trim()
              ? [event.payload.text.trim()]
              : [],
          ),
          state: loadedState,
          hasMore: page.has_more,
          previousMore: more,
        });
        cursor.current = page.cursor;
        setEvents((current) =>
          [
            ...new Map(
              [...current, ...page.events].map((event) => [event.event_id, event]),
            ).values(),
          ].sort((a, b) => a.seq - b.seq),
        );
        setMore(page.has_more);
      },
      errorMessage: (cause) => {
        if (!(cause instanceof ApiError && cause.status === 404)) return (cause as Error).message;
        // Its name, members and transcript go at once, whether or not home's list refreshes.
        setGone(true);
        setEvents([]);
        setNotice("That group chat is no longer available to you.");
        callbacks.current.onGone?.();
        return "";
      },
    },
  );

  // While a room is open, its stream asks the server to watch it, and a `group` notice names new events.
  const reloadRoom = useRef(resource.reload);
  useInsertionEffect(() => {
    reloadRoom.current = resource.reload;
  });
  useEffect(() => {
    if (!roomId) return;
    // Notices that arrive while the room loads share one more load after it, instead of each
    // restarting it. This room's own reload does nothing once another room is open.
    const reload = reloadRoom.current;
    const controller = new AbortController();
    let loading = false,
      again = false;
    const refresh = () => {
      if (controller.signal.aborted) return;
      if (loading) {
        again = true;
        return;
      }
      loading = true;
      void reload().finally(() => {
        loading = false;
        if (!controller.signal.aborted && again) {
          again = false;
          refresh();
        }
      });
    };
    const stream = openManagedStream({
      path: `/events?group=${encodeURIComponent(roomId)}`,
      onChange: refresh,
      named: {
        // Every notice counts, even one at the cursor: the server also announces driver status
        // changes, such as a new pending approval, that add no event.
        group: (data) => {
          try {
            if ((JSON.parse(data) as { roomId?: string }).roomId === roomId) refresh();
          } catch {
            refresh();
          }
        },
      },
    });
    // The household stream's catalog notice also covers this room leaving the person's list, which ends
    // this stream without a notice of its own.
    window.addEventListener(GROUPS_EVENT, refresh);
    return () => {
      controller.abort();
      stream.close();
      window.removeEventListener(GROUPS_EVENT, refresh);
    };
  }, [roomId]);

  return {
    room: resource.data?.state ?? null,
    events,
    more,
    loadMore: resource.reload,
    reload: resource.reload,
    error: resource.error || partialLoadError,
    gone,
    notice,
  };
}
