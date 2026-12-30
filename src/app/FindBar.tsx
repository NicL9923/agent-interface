import { useEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type { SearchHit } from "../shared/discovery";
import { request } from "../client-api";
import { Icon } from "../components/Icon";
import type { SavedConversation } from "./storage";
import { localMatches, mergeFindMatches } from "./transcript-logic";
import type { FindMatch } from "./transcript-logic";
import { shownMessages, matchStaticRanges } from "./find-ranges";
import { useStableCallback } from "./use-stable-callback";
import { imeKey } from "./ime";

/** Server search waits for a pause in typing, and needs at least this many characters. */
const SEARCH_DELAY = 300;
const SEARCH_MIN = 2;
/** Streamed conversation updates with the same query share one scan per window. */
const CONVERSATION_SCAN_DELAY = 250;
const highlights = () =>
  typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined"
    ? CSS.highlights
    : undefined;

/**
 * Find in this chat. Loaded messages match as the person types; server search then adds matches in
 * history not loaded yet, which open the conversation at that message. Enter goes to the older match,
 * Shift+Enter to the newer one, and Escape closes.
 */
export function FindBar({
  botId,
  conversation,
  scroll,
  openMessage,
  onClose,
}: {
  botId: string;
  conversation: SavedConversation | null;
  scroll: RefObject<HTMLDivElement | null>;
  openMessage: (messageId: string, mark?: boolean, needle?: string, occurrence?: number) => void;
  onClose: () => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [localResult, setLocal] = useState<{
    needle: string;
    matches: FindMatch[];
    loadedIds: Set<string>;
  }>({
    needle: "",
    matches: [],
    loadedIds: new Set(),
  });
  const [remote, setRemote] = useState<{
    query: string;
    hits: SearchHit[];
    cursor?: string | undefined;
    loading?: boolean | undefined;
    partial?: boolean | undefined;
    failed?: boolean | undefined;
  } | null>(null);
  const [selected, setSelected] = useState<FindMatch | null>(null);
  const needle = query.trim();
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const scanState = useRef<{
    query: string;
    scroll: HTMLDivElement | null;
    timer?: ReturnType<typeof setTimeout> | undefined;
  }>({ query: "", scroll: null });
  useEffect(() => () => clearTimeout(scanState.current.timer), []);
  const runScan = useStableCallback(() => {
    // Retire history hits only when the same scan can replace them with loaded occurrences.
    setLocal({
      needle,
      matches: scroll.current ? localMatches(shownMessages(scroll.current), needle) : [],
      loadedIds: new Set(conversation?.messages.map((message) => message.id)),
    });
  });
  // Loaded matches follow what is on screen, including replies still arriving. A new query scans
  // at once; streamed conversation updates with the same query coalesce into a trailing scan.
  useEffect(() => {
    const sameSearch =
      scanState.current.query === query && scanState.current.scroll === scroll.current;
    scanState.current.query = query;
    scanState.current.scroll = scroll.current;
    if (sameSearch) {
      if (!needle || scanState.current.timer !== undefined) return;
      scanState.current.timer = setTimeout(() => {
        scanState.current.timer = undefined;
        runScan();
      }, CONVERSATION_SCAN_DELAY);
      return;
    }
    clearTimeout(scanState.current.timer);
    scanState.current.timer = undefined;
    const controller = new AbortController();
    queueMicrotask(() => {
      if (!controller.signal.aborted) runScan();
    });
    return () => {
      controller.abort();
    };
  }, [query, needle, conversation, scroll, runScan]);
  // Only the latest query's response counts; an older one that lands late is dropped.
  const latest = useRef(0);
  const fetchPage = useStableCallback(
    async (q: string, ticket: number, previous?: NonNullable<typeof remote>) => {
      setRemote((current) =>
        previous
          ? { ...previous, loading: true }
          : {
              query: q,
              hits: [],
              loading: true,
              ...(current?.query === q && current.failed ? { failed: true } : {}),
            },
      );
      try {
        const result = await request("GET /search", {
          query: { q, botId, ...(previous?.cursor ? { cursor: previous.cursor } : {}) },
        });
        if (ticket !== latest.current) return;
        setRemote({
          query: q,
          hits: previous ? [...previous.hits, ...result.hits] : result.hits,
          cursor: result.nextCursor,
          partial: previous?.partial || result.unavailableBots?.includes(botId),
        });
      } catch {
        if (ticket === latest.current)
          setRemote({
            query: q,
            hits: previous?.hits ?? [],
            cursor: previous?.cursor,
            partial: previous?.partial,
            failed: true,
          });
      }
    },
  );
  useEffect(() => {
    const q = query.trim();
    const ticket = ++latest.current;
    if (q.length < SEARCH_MIN) return;
    const timer = setTimeout(() => void fetchPage(q, ticket), SEARCH_DELAY);
    return () => clearTimeout(timer);
  }, [query, botId, fetchPage]);
  const local = useMemo(
    () => (localResult.needle === needle ? localResult.matches : []),
    [localResult, needle],
  );
  const sessionId = conversation?.sessionId;
  const matches = useMemo(
    () =>
      mergeFindMatches(local, remote?.query === needle ? remote.hits : [], {
        botId,
        ...(sessionId !== undefined ? { sessionId } : {}),
        loadedIds: localResult.loadedIds,
      }),
    [local, remote, needle, botId, sessionId, localResult.loadedIds],
  );
  const chosen = selected
    ? matches.findIndex(
        (match) =>
          match.messageId === selected.messageId &&
          (match.occurrence ?? 0) === (selected.occurrence ?? 0),
      )
    : -1;
  const index = chosen >= 0 ? chosen : matches.length - 1;
  const current = matches[index];
  if (current && chosen < 0) setSelected(current);
  useEffect(() => {
    const registry = highlights(),
      container = scroll.current;
    if (!container || !needle) return;
    const ranges = new Map<string, AbstractRange[]>();
    for (const match of local) {
      if (ranges.has(match.messageId)) continue;
      const item = container.querySelector<HTMLElement>(
        `article[data-message-id="${CSS.escape(match.messageId)}"]`,
      );
      if (item) ranges.set(match.messageId, matchStaticRanges(item, needle));
    }
    const active = current?.loaded
      ? ranges.get(current.messageId)?.[current.occurrence ?? 0]
      : undefined;
    const code = active?.startContainer.parentElement?.closest<HTMLElement>(".markdown-code-body");
    if (code) code.dataset.findExpanded = "";
    if (registry) {
      const all = new Highlight();
      for (const group of ranges.values()) for (const range of group) all.add(range);
      registry.set("find-match", all);
      if (active) registry.set("find-current", new Highlight(active));
    }
    return () => {
      if (code) delete code.dataset.findExpanded;
      registry?.delete("find-match");
      registry?.delete("find-current");
    };
  }, [local, needle, current, scroll]);
  useEffect(() => {
    if (current?.loaded && needle)
      openMessage(current.messageId, false, needle, current.occurrence);
  }, [current?.messageId, current?.loaded, current?.occurrence, needle, openMessage]);
  const [openedRemoteId, setOpenedRemoteId] = useState<string | null>(null);
  const go = (delta: number) => {
    if (!matches.length) return;
    // If the newest remote-only match is selected but not yet loaded/opened, Enter opens it first instead of skipping it.
    if (current && !current.loaded && openedRemoteId !== current.messageId) {
      setOpenedRemoteId(current.messageId);
      openMessage(current.messageId, true, needle);
      return;
    }
    const next = matches[(index + delta + matches.length) % matches.length];
    if (!next) return;
    setSelected(next);
    setOpenedRemoteId(next.loaded ? null : next.messageId);
    openMessage(next.messageId, true, needle, next.occurrence);
  };
  const remoteForQuery = remote?.query === query.trim() ? remote : null;
  const searching =
    query.trim().length >= SEARCH_MIN &&
    (!remoteForQuery || (!!remoteForQuery.loading && !remoteForQuery.failed));
  const remoteIncomplete = remoteForQuery?.failed || remoteForQuery?.partial;
  const status = !needle
    ? ""
    : matches.length
      ? `${index + 1} of ${matches.length}${remoteIncomplete ? " (loaded only)" : ""}`
      : remoteForQuery?.cursor
        ? "More history"
        : searching
          ? "Searching…"
          : remoteIncomplete
            ? "0 loaded · older history unavailable"
            : "No matches";
  return (
    // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Delegates Escape from the search input and toolbar buttons inside the search landmark.
    <div
      className="find-bar absolute top-2.5 right-[max(16px,calc((100%-760px)/2))] z-[3] flex w-[min(500px,calc(100%-32px))] items-center gap-1 rounded-xl border border-line bg-raised py-1 pr-1 pl-3 text-muted-text shadow-[0_8px_26px_rgb(0_0_0/12%)] focus-within:border-brand phone:right-2 phone:left-2 phone:z-[5] phone:w-auto"
      role="search"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !imeKey(event.nativeEvent)) {
          event.preventDefault();
          onClose();
        }
      }}
    >
      <Icon name="search" size={16} />
      <input
        ref={input}
        type="search"
        className="min-w-0 flex-1 border-0 bg-transparent px-1 py-2 text-ink focus-visible:outline-none [&::-webkit-search-cancel-button]:appearance-none"
        aria-label="Find in chat"
        placeholder="Find in chat"
        value={query}
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelected(null);
        }}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || imeKey(event.nativeEvent)) return;
          event.preventDefault();
          go(event.shiftKey ? 1 : -1);
        }}
      />
      <span className="find-count shrink-0 text-xs whitespace-nowrap tabular-nums" role="status">
        {status}
      </span>
      {remoteForQuery?.failed ? (
        <button
          type="button"
          className="inline-flex h-7 min-h-0 shrink-0 items-center rounded-lg px-2 py-0 text-xs"
          aria-label="Retry searching older messages"
          disabled={remoteForQuery.loading}
          onClick={() =>
            void fetchPage(
              remoteForQuery.query,
              ++latest.current,
              remoteForQuery.cursor ? remoteForQuery : undefined,
            )
          }
        >
          {remoteForQuery.loading ? "…" : "Retry"}
        </button>
      ) : (
        remoteForQuery?.cursor && (
          <button
            type="button"
            className="inline-flex h-7 min-h-0 shrink-0 items-center rounded-lg px-2 py-0 text-xs"
            aria-label="Load older matches"
            disabled={remoteForQuery.loading}
            onClick={() => void fetchPage(remoteForQuery.query, ++latest.current, remoteForQuery)}
          >
            {remoteForQuery.loading ? "…" : "More"}
          </button>
        )
      )}
      <button
        type="button"
        className="icon-button h-[34px] w-[34px] rounded-lg coarse:h-[44px] coarse:w-[44px]"
        aria-label="Older match"
        title="Older match (Enter)"
        disabled={!matches.length}
        onClick={() => go(-1)}
      >
        <Icon name="up" size={16} />
      </button>
      <button
        type="button"
        className="icon-button h-[34px] w-[34px] rounded-lg coarse:h-[44px] coarse:w-[44px]"
        aria-label="Newer match"
        title="Newer match (Shift+Enter)"
        disabled={!matches.length}
        onClick={() => go(1)}
      >
        <Icon name="down" size={16} />
      </button>
      <button
        type="button"
        className="icon-button h-[34px] w-[34px] rounded-lg coarse:h-[44px] coarse:w-[44px]"
        aria-label="Close find"
        title="Close (Escape)"
        onClick={onClose}
      >
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}
