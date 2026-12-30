import type { SaveItem } from "../shared/api";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, connectionLost, onAppBack, request } from "../client-api";
import { useAction, type ActionContext } from "../app/use-action";
import { useStableCallback } from "../app/use-stable-callback";
import { FormMessage } from "./ui/form-message";
import { NativeSelect } from "./ui/native-select";
import type { Bootstrap, Bot, Message } from "../shared/types";
import type {
  AutomationOverview,
  HistoryPage,
  SavedItem,
  SearchHit,
  UsageSummary,
} from "../shared/discovery";
import {
  AgentExchange,
  AgentExchangeGroup,
  ExchangeBots,
  exchangeRuns,
  isAgentExchange,
} from "./AgentExchange";
import { ActionReceipt } from "./ActionReceipt";
import { MessageMarkdown } from "./MessageMarkdown";
import { isActivityMessage, isBotHandoffTool, messageOrigin } from "../shared/message-origin";
import { excerpt, withoutBotTag } from "../shared/event-copy";
import { Icon } from "./Icon";
import { useConfirmedAction } from "./ConfirmIdentity";
import {
  HISTORY_PAGE_SIZE,
  routineResultLabel,
  SEARCH_DEBOUNCE_MS,
  SEARCH_MIN_CHARS,
  SEARCH_QUERY_LIMIT,
} from "../shared/discovery";
import { BackgroundLimitControl, UsageBySource } from "./UsageBreakdown";
import { When } from "./When";
import { cn } from "../lib/utils";
type HistorySave = Extract<SaveItem, { kind: "session" }>;
export { SEARCH_DEBOUNCE_MS, SEARCH_MIN_CHARS } from "../shared/discovery";
export function DiscoveryPanel({
  bootstrap,
  search,
  tabRequest,
  onTabChange,
  onRoutine,
  onOpenMessage,
  onOpenBotDetails,
  onEditBotRoutines,
  notify,
}: {
  bootstrap: Bootstrap;
  /** Words to search for at once, as from the command palette. A new id searches again. */
  search?: { text: string; id: number };
  tabRequest?: { tab: "search" | "saved" | "automations"; id: number };
  /** Says which of its pages is showing, which the header and home name. */
  onTabChange?: (tab: "search" | "saved" | "automations") => void;
  onRoutine: (botId: string, routineId: string, resultId?: string) => void;
  /** Opens the live conversation at a message, for hits in an assistant's current session. */
  onOpenMessage?: (botId: string, messageId: string) => void;
  onOpenBotDetails?: (botId: string) => void;
  onEditBotRoutines?: (bot: Bot) => void;
  /** Shows the app's short notice, with Undo when there is something to take back. */
  notify?: (message: string, undo?: () => void) => void;
}) {
  const [tab, setTab] = useState<"search" | "saved" | "automations">(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("view") !== "find") return "search";
    const param = params.get("tab");
    return param === "saved" || param === "automations" ? param : "search";
  });
  const [query, setQuery] = useState("");
  const [botFilter, setBotFilter] = useState("");
  if (botFilter && !bootstrap.bots.some((bot) => bot.id === botFilter)) setBotFilter("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [nextCursor, setNextCursor] = useState<string>();
  const [saved, setSaved] = useState<SavedItem[]>([]);
  const [savedLoaded, setSavedLoaded] = useState(false);
  const [overview, setOverview] = useState<AutomationOverview | null>(null);
  const [page, setPage] = useState<HistoryPage | null>(null);
  const [pageTitle, setPageTitle] = useState("Conversation history");
  const [pinned, setPinned] = useState<Set<string>>(new Set());
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  const panel = useRef<HTMLDivElement>(null);
  const resultPosition = useRef({ top: 0, index: -1 });
  const openingHistory = useRef(false);
  const name = (id: string, fallback = "Assistant") =>
    bootstrap.bots.find((bot) => bot.id === id)?.name || fallback;
  const pinKey = (bot: string, session: string, message?: string) =>
    JSON.stringify([bot, session, message || null]);
  const conversationTitle = (bot: string, session: string) =>
    hits.find((hit) => hit.botId === bot && hit.sessionId === session)?.title ||
    saved.find((item) => item.botId === bot && item.sessionId === session && !item.messageId)
      ?.title ||
    "Saved conversation";
  const [savedMessage, setSavedMessage] = useState<string | undefined>();
  const { busy, error, notice, run, setNotice, reset } = useAction();
  const identity = useConfirmedAction<ActionContext>(
    run,
    "This routine runs a script on the WildBots host. Sign in again to turn it on. This lasts 2 hours.",
  );
  const changeTab = useStableCallback((next: typeof tab) => {
    reset();
    openingHistory.current = false;
    setSavingKey(null);
    setPage(null);
    setTab(next);
  });
  useEffect(() => {
    onTabChange?.(tab);
  }, [tab, onTabChange]);
  useEffect(() => {
    const url = new URL(location.href);
    if (url.searchParams.get("view") !== "find") return;
    if (tab === "search") url.searchParams.delete("tab");
    else url.searchParams.set("tab", tab);
    window.history.replaceState(window.history.state, "", url);
  }, [tab]);
  const lastTabRequestId = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!tabRequest || tabRequest.id === lastTabRequestId.current) return;
    lastTabRequestId.current = tabRequest.id;
    changeTab(tabRequest.tab);
  }, [tabRequest, changeTab]);
  // Each search outdates the ones before it, so a slow answer for older words never replaces newer results.
  const pendingSearch = useRef<AbortController | null>(null);
  const [searchNotice, setSearchNotice] = useState("");
  // Activity disconnects effects while a chat covers the list. Invalidate reads even if
  // a response is already queued, and allow the next panel action to start immediately.
  useEffect(
    () => () => {
      pendingSearch.current?.abort();
      openingHistory.current = false;
      reset();
    },
    [reset],
  );
  const searched = useRef("");
  const missing = useRef({ bots: new Set<string>(), routines: false });
  const [searchedKey, setSearchedKey] = useState("");
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState("");
  // The reads that could not reach the app, repeated once it answers.
  const lostSearch = useRef<[text: string, filterBot: string, cursor?: string] | null>(null);
  const lostTab = useRef(false);
  const find = useStableCallback(
    async (text: string, filterBot: string = botFilter, cursor?: string) => {
      if (!text.trim()) return;
      if (openingHistory.current) {
        reset();
        openingHistory.current = false;
      }
      pendingSearch.current?.abort();
      const controller = new AbortController();
      pendingSearch.current = controller;
      const key = `${text.trim()}\0${filterBot}`;
      if (key !== searched.current) {
        setHits([]);
        setSearchNotice("");
      }
      searched.current = key;
      lostSearch.current = null;
      if (!cursor) setNextCursor(undefined);
      setSearchedKey(key);
      setSearching(true);
      setSearchError("");
      try {
        const result = await request("GET /search", {
          signal: controller.signal,
          query: {
            q: text.trim(),
            ...(filterBot ? { botId: filterBot } : {}),
            ...(cursor ? { cursor } : {}),
          },
        });
        if (controller.signal.aborted) return;
        setHits((current) => (cursor ? [...current, ...result.hits] : result.hits));
        setNextCursor(result.nextCursor);
        // A later page cannot fill gaps above its cursor.
        if (!cursor) missing.current = { bots: new Set(), routines: false };
        for (const id of result.unavailableBots) missing.current.bots.add(id);
        missing.current.routines ||= !!result.routinesUnavailable;
        const warnings = [
          missing.current.bots.size
            ? `Could not search ${missing.current.bots.size} assistant(s).`
            : "",
          missing.current.routines ? "Routine results may be incomplete." : "",
        ].filter(Boolean);
        setSearchNotice(
          warnings.join(" ") || (cursor || result.hits.length ? "" : "No matching conversations."),
        );
      } catch (cause) {
        if (controller.signal.aborted) return;
        if (connectionLost(cause))
          lostSearch.current = cursor !== undefined ? [text, filterBot, cursor] : [text, filterBot];
        setSearchError((cause as Error).message);
      } finally {
        if (!controller.signal.aborted) {
          pendingSearch.current = null;
          setSearching(false);
        }
      }
    },
  );
  const trimmedQuery = query.trim();
  useEffect(() => {
    const text = query.trim();
    const key = `${text}\0${botFilter}`;
    if (pendingSearch.current && (pendingSearch.current.signal.aborted || tab !== "search")) {
      pendingSearch.current?.abort();
      pendingSearch.current = null;
      if (!hits.length) searched.current = "";
      setSearching(false);
    }
    if (key !== searched.current) {
      pendingSearch.current?.abort();
      pendingSearch.current = null;
      if (openingHistory.current) {
        reset();
        openingHistory.current = false;
      }
      searched.current = "";
      lostSearch.current = null;
      setSearching(false);
      setSearchError("");
      setSearchedKey("");
      setNextCursor(undefined);
      setHits([]);
      setSearchNotice("");
    }
    if (tab !== "search" || key === searched.current) return;
    if (text.length < SEARCH_MIN_CHARS) return;
    // Enter may already have searched these words meanwhile.
    const timer = setTimeout(() => {
      if (key !== searched.current) void find(text, botFilter);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, botFilter, tab, find, reset, hits.length]);
  // A pointer user opens search to type. On touch, focusing would cover the page with the keyboard.
  useEffect(() => {
    if (window.matchMedia?.("(pointer: fine)").matches) searchInput.current?.focus();
  }, []);
  const lastSearchId = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!search || search.id === lastSearchId.current) return;
    lastSearchId.current = search.id;
    changeTab("search");
    setQuery(search.text);
    setBotFilter("");
    if (search.text.trim()) void find(search.text, "");
  }, [search, changeTab, find]);
  const live = (hit: { botId: string; sessionId?: string; messageId?: string }) =>
    !!onOpenMessage &&
    !!hit.messageId &&
    !!hit.sessionId &&
    bootstrap.bots.find((bot) => bot.id === hit.botId)?.sessionId === hit.sessionId;
  // Change the picker, caption and rows together, only after a successful read.
  const usageDays = overview?.days ?? 30;
  const loadOverview = useStableCallback(
    async ({ current }: ActionContext, days: number = usageDays) => {
      const result = await request(
        "GET /automations",
        days === 30 ? undefined : { query: { days } },
      );
      if (!current()) return;
      lostTab.current = false;
      setOverview({ ...result, days: result.days ?? days });
    },
  );
  const loadTab = useStableCallback(() => {
    const work = async ({ current }: ActionContext) => {
      lostTab.current = false;
      if (tab === "saved") {
        setSavedLoaded(false);
        const items = await request("GET /saved");
        if (current()) {
          setSaved(items);
          setSavedLoaded(true);
          setPinned(
            new Set(
              items
                .filter((item) => item.kind === "session" && item.sessionId)
                .map((item) => pinKey(item.botId, item.sessionId!, item.messageId)),
            ),
          );
        }
      }
      if (tab === "automations") await loadOverview({ current });
    };
    void run(work, {
      onError: (cause) => {
        lostTab.current = connectionLost(cause);
      },
    });
  });
  useEffect(() => {
    loadTab();
  }, [tab, bootstrap.user.id, loadTab]);
  useEffect(
    () =>
      onAppBack(() => {
        if (lostTab.current) loadTab();
        if (lostSearch.current && tab === "search") void find(...lostSearch.current);
      }),
    [tab, loadTab, find],
  );
  async function history(
    botId: string,
    sessionId: string,
    offset = 0,
    messageId?: string,
    searchHit = false,
    title?: string,
    afterSeq?: number,
  ) {
    await run(async ({ current }) => {
      if (!page) openingHistory.current = true;
      const params = { botId, sessionId };
      let value: HistoryPage;
      try {
        value = await request("GET /bots/:botId/history/:sessionId", {
          params,
          query: {
            offset,
            ...(messageId !== undefined ? { messageId } : {}),
            ...(afterSeq !== undefined ? { afterSeq } : {}),
          },
        });
      } catch (error) {
        if (!searchHit || !messageId || !(error instanceof ApiError) || error.status !== 404)
          throw error;
        if (!current()) return;
        value = await request("GET /bots/:botId/history/:sessionId", {
          params,
          query: { offset: 0 },
        });
        messageId = undefined;
      }
      if (!current()) return;
      messageId = value.targetMessageId ?? messageId;
      if (messageId && !value.messages.some((message) => message.id === messageId))
        throw new Error("This saved reply is unavailable. Its original history changed.");
      openingHistory.current = false;
      setSavedMessage(messageId);
      setPageTitle(
        title ||
          (page?.botId === botId && page.sessionId === sessionId
            ? pageTitle
            : conversationTitle(botId, sessionId)),
      );
      setPage(value);
    });
  }
  useEffect(() => {
    if (!savedMessage || !page) return;
    const item = document.getElementById(`history-${savedMessage}`);
    for (let parent = item?.parentElement; parent; parent = parent.parentElement)
      if (parent instanceof HTMLDetailsElement) parent.open = true;
    item?.scrollIntoView?.({ block: "center" });
  }, [page, savedMessage]);
  useEffect(() => {
    if (!page && returning.current) {
      const { top, index } = resultPosition.current;
      const row = panel.current?.querySelectorAll<HTMLElement>(".today-row")[index];
      if (panel.current) panel.current.scrollTop = top;
      (row ?? activeTab.current)?.focus({ preventScroll: true });
      returning.current = false;
    }
  }, [page]);
  const back = () => {
    reset();
    setSavingKey(null);
    returning.current = true;
    setPage(null);
  };
  /** Saves a removed item again, back where it was in the list. */
  async function restoreSaved(item: SavedItem, index: number) {
    const { botId, title } = item;
    try {
      const restored = await request("POST /saved", {
        body:
          item.kind === "session"
            ? {
                kind: "session",
                botId,
                title,
                sessionId: item.sessionId!,
                ...(item.messageId !== undefined
                  ? { messageId: item.messageId }
                  : item.offset !== undefined
                    ? { offset: item.offset }
                    : {}),
              }
            : {
                kind: "routine",
                botId,
                title,
                routineId: item.routineId!,
                resultId: item.resultId!,
              },
      });
      setSaved((rows) =>
        rows.filter((row) => row.id !== restored.id).toSpliced(index, 0, restored),
      );
      if (item.kind === "session")
        setPinned((previous) =>
          new Set(previous).add(pinKey(botId, item.sessionId!, item.messageId)),
        );
    } catch (err) {
      notify?.(`Couldn't restore ${title}. ${err instanceof Error ? err.message : "Try again."}`);
    }
  }
  /** Saves a conversation, or a reply titled from `reply`, its Markdown. */
  async function pin(item: HistorySave, reply?: string) {
    const key = pinKey(item.botId, item.sessionId, item.messageId);
    if (busy || pinned.has(key)) return;
    await run(
      async ({ current }) => {
        setSavingKey(key);
        try {
          // The Markdown parser that titles a reply loads only when someone saves one.
          const title =
            reply === undefined
              ? item.title
              : (await import("../shared/plain-text")).replyTitle(reply);
          await request("POST /saved", { body: { ...item, title } });
          if (current()) setPinned((previous) => new Set([...previous, key]));
        } finally {
          if (current()) setSavingKey(null);
        }
      },
      { success: "Saved. Find it in Saved items." },
    );
  }
  const saveControl = (item: HistorySave, reply?: string) => {
    const key = pinKey(item.botId, item.sessionId, item.messageId),
      done = pinned.has(key);
    return (
      <button
        className="history-save min-h-[44px] border border-line bg-raised px-3 py-2 text-ink aria-disabled:cursor-default aria-disabled:bg-rail aria-disabled:text-message-meta"
        aria-disabled={busy || done}
        onClick={() => void pin(item, reply)}
      >
        {done
          ? "Saved"
          : savingKey === key
            ? "Saving…"
            : item.messageId
              ? "Save reply"
              : "Save conversation"}
      </button>
    );
  };
  const speaker = (message: Message) =>
    messageOrigin(message)?.kind === "scheduled"
      ? "Scheduled"
      : isActivityMessage(message)
        ? "Activity"
        : message.toolCall || isAgentExchange(message)
          ? null
          : message.role === "assistant"
            ? name(page!.botId)
            : message.role === "user"
              ? message.sender?.id === bootstrap.user.id
                ? "You"
                : message.sender?.name || "User"
              : message.role === "system"
                ? "System"
                : "Tool";
  const exchangeBots = useMemo(
    () => (page ? { bots: bootstrap.bots, currentBotId: page.botId } : null),
    [bootstrap.bots, page],
  );
  return (
    <div
      ref={panel}
      onClickCapture={(event) => {
        if (page) return;
        const row = (event.target as Element).closest(".today-row");
        if (!row) return;
        const container = event.currentTarget;
        resultPosition.current = {
          top: container.scrollTop,
          index: Array.from(container.querySelectorAll(".today-row")).indexOf(row),
        };
      }}
      className="discovery-panel @container [overflow-wrap:anywhere] mx-auto min-h-0 flex-1 box-border w-full max-w-[960px] overflow-y-auto [--discovery-padding:24px] [padding:var(--discovery-padding)_clamp(16px,5vw,64px)] max-[600px]:[--discovery-padding:16px] max-[600px]:p-[var(--discovery-padding)] [&_.history-heading_h2]:mt-[18px] [&_.history-heading_h2]:mb-1.5 [&_.history-heading_h2]:text-lg [&_h2]:m-0 [&_h2]:mb-1 [&_h2]:text-[0.9375rem] [&_button:not(.today-row)]:px-3 [&_button:not(.today-row)]:py-[7px] [&_button:not(.today-row)]:text-[0.8125rem] max-[600px]:[&_button:not(.today-row)]:min-h-[44px] [&_.today-row-copy_small]:text-[0.8125rem] [&_.today-row-copy_small]:leading-normal"
    >
      <nav
        className="view-tabs mb-[18px] flex flex-col gap-0.5 @min-[17.5rem]:flex-row @min-[17.5rem]:flex-wrap @min-[30rem]:inline-flex rounded-[11px] border border-line bg-rail p-[3px]"
        aria-label="Search, saved items and automations"
      >
        {(["search", "saved", "automations"] as const).map((value) => (
          <button
            key={value}
            ref={tab === value ? activeTab : undefined}
            className="flex-auto rounded-lg border-0 px-3.5 py-1.5 whitespace-nowrap text-muted-text [overflow-wrap:normal] aria-pressed:bg-raised aria-pressed:text-ink aria-pressed:shadow-[0_1px_3px_#0000001a]"
            aria-pressed={tab === value}
            onClick={() => changeTab(value)}
          >
            {value === "search" ? "Search" : value === "saved" ? "Saved items" : "Automations"}
          </button>
        ))}
      </nav>
      {!page && (error || (tab === "search" && searchError)) && (
        <FormMessage tone="error">{error || searchError}</FormMessage>
      )}
      {!page && tab === "search" && searchNotice && (
        <FormMessage tone="notice">{searchNotice}</FormMessage>
      )}
      {notice && <FormMessage tone="notice">{notice}</FormMessage>}
      {busy && <p role="status">Loading...</p>}
      {page && exchangeBots ? (
        <ExchangeBots.Provider value={exchangeBots}>
          <section className="discovery-history">
            <header className="history-heading sticky top-[calc(-1*var(--discovery-padding))] z-3 mb-3 border-b border-line bg-surface pt-[calc(8px+var(--discovery-padding))] pb-3">
              <button className="discovery-back !border-0 !pl-0 text-muted-text" onClick={back}>
                ‹ Back to results
              </button>
              <h2 className="my-1.5 text-[1.0625rem]">{pageTitle}</h2>
              <p className="m-0 text-sm text-muted-text">{name(page.botId)} · Read-only history</p>
              {error && <FormMessage tone="error">{error}</FormMessage>}
            </header>
            <p className="muted discovery-hint mt-2 mb-3">
              Read-only archive. This view does not change the assistant's active conversation.
            </p>
            {saveControl({
              kind: "session",
              botId: page.botId,
              sessionId: page.sessionId,
              title: conversationTitle(page.botId, page.sessionId).slice(0, 120),
            })}
            {exchangeRuns(page.messages).map((run) => {
              const rows = run.map((message) => (
                <article
                  className="history-message border-b border-line py-3.5 [overflow-wrap:anywhere] [&_a]:block"
                  id={`history-${message.id}`}
                  key={message.id}
                  style={
                    savedMessage === message.id
                      ? { borderLeft: "3px solid var(--accent)", paddingLeft: 12 }
                      : undefined
                  }
                >
                  {(speaker(message) ||
                    (message.role === "assistant" && !isActivityMessage(message))) && (
                    <div className="history-message-heading mb-2 flex flex-wrap items-center gap-3 [&>small]:text-[0.8125rem] [&>small]:text-muted-text">
                      {speaker(message) && <small>{speaker(message)}</small>}
                      {message.role === "assistant" &&
                        !message.interim &&
                        !isActivityMessage(message) &&
                        saveControl(
                          {
                            kind: "session",
                            botId: page.botId,
                            sessionId: page.sessionId,
                            messageId: message.id,
                            title: "Saved reply",
                          },
                          message.text,
                        )}
                    </div>
                  )}
                  {isAgentExchange(message) ? (
                    <AgentExchange message={message} recipient={name(page.botId)} />
                  ) : isActivityMessage(message) ? (
                    <details>
                      <summary>
                        {withoutBotTag(messageOrigin(message)?.title ?? "") || "Activity details"}
                      </summary>
                      <MessageMarkdown text={message.text} />
                    </details>
                  ) : message.toolCall && !isBotHandoffTool(message.toolCall.name) ? (
                    <ActionReceipt call={message.toolCall} />
                  ) : (
                    <MessageMarkdown text={message.text} />
                  )}
                  {message.files?.map((file) => (
                    <a
                      key={file.id}
                      href={`/api/files/${encodeURIComponent(file.id)}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {file.name}
                    </a>
                  ))}
                </article>
              ));
              const first = run[0];
              return first && isAgentExchange(first) ? (
                <AgentExchangeGroup key={first.id} messages={run} recipient={name(page.botId)}>
                  {rows}
                </AgentExchangeGroup>
              ) : (
                rows
              );
            })}
            <div className="discovery-actions mt-2.5 flex flex-wrap gap-2">
              <button
                disabled={busy || page.offset === 0}
                onClick={() =>
                  void history(
                    page.botId,
                    page.sessionId,
                    Math.max(0, page.offset - HISTORY_PAGE_SIZE),
                  )
                }
              >
                Previous page
              </button>
              <button
                disabled={busy || !page.hasMore}
                onClick={() =>
                  void history(
                    page.botId,
                    page.sessionId,
                    page.offset + HISTORY_PAGE_SIZE,
                    undefined,
                    false,
                    undefined,
                    page.nextAfterSeq,
                  )
                }
              >
                Next page
              </button>
            </div>
          </section>
        </ExchangeBots.Provider>
      ) : (
        <>
          {tab === "search" && (
            <>
              <form
                className="discovery-search flex flex-wrap gap-2"
                role="search"
                onSubmit={(event) => {
                  event.preventDefault();
                  void find(query);
                }}
              >
                <div className="discovery-search-control relative min-w-0 flex-[1_1_200px] phone:basis-full">
                  <input
                    ref={searchInput}
                    type="search"
                    className="w-full min-w-0 flex-1 pr-12 [&::-webkit-search-cancel-button]:appearance-none"
                    aria-label="Search conversations"
                    placeholder="Answers, files, or a topic"
                    maxLength={SEARCH_QUERY_LIMIT}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                  />
                  {query && (
                    <button
                      className="discovery-search-clear absolute inset-y-0 right-0 flex min-h-[44px] w-[44px] items-center justify-center !border-0 !p-0 text-muted-text"
                      type="button"
                      aria-label="Clear search"
                      onClick={() => {
                        setQuery("");
                        searchInput.current?.focus();
                      }}
                    >
                      <Icon name="close" size={16} />
                    </button>
                  )}
                </div>
                {bootstrap.bots.length > 1 && (
                  <NativeSelect
                    className="min-w-0 max-w-[36%] phone:max-w-none phone:flex-[1_1_10rem]"
                    aria-label="Filter search by assistant"
                    value={botFilter}
                    onChange={(event) => setBotFilter(event.target.value)}
                  >
                    <option value="">All assistants</option>
                    {bootstrap.bots.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.name}
                      </option>
                    ))}
                  </NativeSelect>
                )}
                <button disabled={busy || !query.trim()}>Search</button>
              </form>
              <p className="sr-only" role="status">
                {searching
                  ? "Searching…"
                  : searchedKey && hits.length
                    ? `${hits.length} ${hits.length === 1 ? "result" : "results"}`
                    : ""}
              </p>
              <p className="muted discovery-hint mt-2 mb-3">
                Searches answers, attachment names and routine previews across your assistants.
              </p>
              <div className="discovery-results grid gap-2" aria-busy={searching}>
                {hits.map((hit, hitIndex) => (
                  <button
                    className="today-row flex min-w-0 items-center gap-3 bg-raised px-4 py-3 text-left"
                    key={`${hit.botId}:${hit.sessionId}:${hit.messageId ?? hit.resultId ?? hitIndex}`}
                    onClick={() =>
                      hit.routineId
                        ? onRoutine(hit.botId, hit.routineId, hit.resultId)
                        : live(hit)
                          ? onOpenMessage!(hit.botId, hit.messageId!)
                          : void history(
                              hit.botId,
                              hit.sessionId,
                              hit.offset ?? 0,
                              hit.messageId,
                              true,
                              hit.title,
                            )
                    }
                  >
                    <span className="today-row-copy grid min-w-0 flex-1 gap-1 text-left [overflow-wrap:anywhere] [&_small]:text-muted-text">
                      <strong>{hit.title}</strong>
                      <small>
                        {hit.title !== name(hit.botId, hit.botName) &&
                          `${name(hit.botId, hit.botName)} · `}
                        {hit.routineId
                          ? "Routine output"
                          : live(hit)
                            ? "Current chat"
                            : "Past conversation"}
                        {hit.updatedAt && (
                          <>
                            {" "}
                            <span className="discovery-meta-part inline-block max-w-full">
                              · Updated <When value={hit.updatedAt} />
                            </span>
                          </>
                        )}
                      </small>
                      <small className="discovery-snippet !text-[0.9375rem] !text-ink">
                        {excerpt(hit.snippet, 300)}
                      </small>
                    </span>
                    <span aria-hidden="true">›</span>
                  </button>
                ))}
              </div>
              {nextCursor && searchedKey === `${trimmedQuery}\0${botFilter}` && (
                <button
                  type="button"
                  className="mt-3 min-h-[44px] w-full"
                  disabled={searching}
                  onClick={() => void find(query, botFilter, nextCursor)}
                >
                  {searching ? "Loading…" : "Load more results"}
                </button>
              )}
            </>
          )}
          {tab === "saved" && (
            <>
              <p className="muted discovery-hint mt-2 mb-3">
                Links to original conversations and routine outputs. Removed originals may be
                unavailable.
              </p>
              {savedLoaded && !error && !saved.length && (
                <p className="discovery-empty py-6 text-muted-text">
                  No saved items yet. Save a conversation from search or an output from routine
                  results.
                </p>
              )}
              {saved.map((item) => (
                <div
                  className="saved-row flex items-center gap-2 max-[600px]:items-start"
                  key={item.id}
                >
                  {/* oxlint-disable-next-line jsx-a11y/control-has-associated-label -- button text is inside nested span/strong children */}
                  <button
                    className="today-row min-w-0 flex-1"
                    onClick={() =>
                      item.kind === "session"
                        ? live(item)
                          ? onOpenMessage!(item.botId, item.messageId!)
                          : void history(
                              item.botId,
                              item.sessionId!,
                              item.offset || 0,
                              item.messageId,
                              false,
                              item.title,
                            )
                        : onRoutine(item.botId, item.routineId!, item.resultId)
                    }
                  >
                    <span className="today-row-copy grid min-w-0 flex-1 gap-1 text-left [overflow-wrap:anywhere] [&_small]:text-muted-text">
                      <strong>{item.title}</strong>
                      <small>
                        {name(item.botId)} ·{" "}
                        {item.kind === "routine"
                          ? "Routine output"
                          : item.messageId
                            ? "Reply"
                            : "Conversation"}{" "}
                        <span className="discovery-meta-part inline-block max-w-full">
                          · Saved <When value={item.createdAt} />
                        </span>
                      </small>
                    </span>
                  </button>
                  <button
                    className="!border-0 text-muted-text"
                    aria-label={`Remove ${item.title}`}
                    disabled={busy}
                    onClick={() =>
                      void run(async ({ current }) => {
                        await request("DELETE /saved/:id", { params: { id: item.id } });
                        notify?.(
                          `Removed ${item.title}`,
                          () => void restoreSaved(item, saved.indexOf(item)),
                        );
                        if (!current()) return;
                        setSaved(saved.filter((row) => row.id !== item.id));
                        if (item.kind === "session" && item.sessionId)
                          setPinned((previous) => {
                            const next = new Set(previous);
                            next.delete(pinKey(item.botId, item.sessionId!, item.messageId));
                            return next;
                          });
                      })
                    }
                  >
                    Remove
                  </button>
                </div>
              ))}
            </>
          )}
          {tab === "automations" && (
            <>
              <div className="discovery-toolbar flex flex-wrap items-center justify-between gap-3">
                <p className="muted discovery-hint mt-2 mb-3">
                  Upcoming work, recent failures, recipients and {usageDays}-day usage.
                </p>
                <button disabled={busy} onClick={() => void run(loadOverview)}>
                  Refresh
                </button>
              </div>
              {overview?.routines.map((row) => (
                <article
                  className="automation-row border-b border-line py-3.5 [overflow-wrap:anywhere] [&>strong]:text-[0.9375rem] [&_p:not(.form-error)]:my-0.5 [&_p:not(.form-error)]:text-sm [&_p:not(.form-error)]:leading-[1.6] [&_p:not(.form-error)]:text-muted-text"
                  key={row.id}
                >
                  <h2>{row.name}</h2>
                  <p>
                    {name(row.botId)} ·{" "}
                    <span
                      className={cn(
                        "discovery-state inline-block rounded-full border border-line bg-rail px-2 py-px text-[0.8125rem] font-semibold text-message-meta",
                        !row.enabled && "paused",
                      )}
                    >
                      {row.enabled ? "Enabled" : "Paused"}
                    </span>
                  </p>
                  <p>
                    {row.running ? (
                      "Running now."
                    ) : !row.enabled ? (
                      "Paused. No runs until you resume."
                    ) : row.nextRunAt ? (
                      <>
                        Next: <When value={row.nextRunAt} />
                      </>
                    ) : (
                      "No upcoming run reported"
                    )}
                  </p>
                  {row.lastStatus && (
                    <p>
                      <span
                        className={
                          row.lastError || row.lastDeliveryError
                            ? "automation-failure text-danger"
                            : undefined
                        }
                      >
                        Last result: {routineResultLabel(row.lastStatus)}
                      </span>
                    </p>
                  )}
                  {(row.lastError || row.lastDeliveryError) && (
                    <p role="status" className="form-error">
                      {row.lastError || row.lastDeliveryError}
                    </p>
                  )}
                  <p>
                    Notify:{" "}
                    {row.recipientIds
                      ?.map(
                        (id) =>
                          bootstrap.household.find((user) => user.id === id)?.name ||
                          "Household member",
                      )
                      .join(", ") || "No routine recipients selected"}
                  </p>
                  <div className="discovery-actions mt-2.5 flex flex-wrap gap-2">
                    <button onClick={() => onRoutine(row.botId, row.id)}>View outputs</button>
                    {row.running && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void run(async (context) => {
                            const { stopped } = await request("POST /routines/:id/stop", {
                              params: { id: row.id },
                            });
                            setNotice(
                              stopped
                                ? `Stopped ${row.name}.`
                                : `${row.name} had already finished.`,
                            );
                            await loadOverview(context);
                          })
                        }
                      >
                        Stop run
                      </button>
                    )}
                    {row.managed ? (
                      <span className="muted">
                        {row.managed === "morning-brief" ? "Morning brief." : "Check-ins."}{" "}
                        {onOpenBotDetails ? (
                          <button type="button" onClick={() => onOpenBotDetails(row.botId)}>
                            Open {name(row.botId)}'s details
                          </button>
                        ) : (
                          `Change them in ${name(row.botId)}'s details.`
                        )}
                      </span>
                    ) : (
                      <>
                        {!row.running && (
                          <button
                            disabled={busy}
                            onClick={() =>
                              void run(async (context) => {
                                await request("POST /routines/:id/run", {
                                  params: { id: row.id },
                                  body: { requestId: crypto.randomUUID() },
                                });
                                setNotice(`Started ${row.name}.`);
                                await loadOverview(context);
                              })
                            }
                          >
                            Run now
                          </button>
                        )}
                        <button
                          disabled={busy}
                          onClick={() =>
                            void identity.perform(async (context) => {
                              await request("PATCH /routines/:id/state", {
                                params: { id: row.id },
                                body: { enabled: !row.enabled },
                              });
                              await loadOverview(context);
                            })
                          }
                        >
                          {row.enabled ? "Pause" : "Resume"}
                        </button>
                        {onEditBotRoutines &&
                          (() => {
                            const targetBot = bootstrap.bots.find((bot) => bot.id === row.botId);
                            return targetBot ? (
                              <button type="button" onClick={() => onEditBotRoutines(targetBot)}>
                                Edit
                              </button>
                            ) : null;
                          })()}
                      </>
                    )}
                  </div>
                </article>
              ))}
              {overview && !overview.routines.length && (
                <p className="discovery-empty py-6 text-muted-text">
                  No routines yet. Create one in assistant settings.
                </p>
              )}
              <div className="today-section-heading">
                <h2>Usage over {usageDays} days</h2>
                <NativeSelect
                  aria-label="Usage timeframe"
                  value={String(usageDays)}
                  disabled={busy}
                  onChange={(event) => {
                    const days = Number(event.target.value);
                    void run((context) => loadOverview(context, days));
                  }}
                >
                  <option value="7">Last 7 days</option>
                  <option value="30">Last 30 days</option>
                  <option value="90">Last 90 days</option>
                </NativeSelect>
              </div>
              <p className="muted discovery-hint mt-2 mb-3">
                Recorded usage, including background work. Estimates and provider invoices may
                differ. Cached input is usually billed at a lower rate.
              </p>
              <Usage days={usageDays} rows={overview?.usage || []} name={name} />
              <UsageBySource rows={overview?.usage || []} />
              {overview?.backgroundLimit && (
                <BackgroundLimitControl
                  limit={overview.backgroundLimit}
                  busy={busy}
                  onChange={(monthlyTokens) =>
                    void run(async (context) => {
                      await request("PUT /usage/background-limit", { body: { monthlyTokens } });
                      await loadOverview(context);
                    })
                  }
                />
              )}
              {!!overview?.unavailableBots.length && (
                <p role="status">
                  Usage unavailable for {overview.unavailableBots.length} assistant(s).
                </p>
              )}
            </>
          )}
        </>
      )}
      {identity.prompt}
    </div>
  );
}
function Usage({
  rows,
  name,
  days,
}: {
  days: number;
  rows: UsageSummary[];
  name: (id: string) => string;
}) {
  const cost = (value: number | null) => (value === null ? "Unknown" : `$${value.toFixed(2)}`);
  const reported = (row: UsageSummary) =>
    cost(row.actualCost) + (row.actualCost !== null && row.partial ? " (partial)" : "");
  return (
    <>
      <div className="usage-table-wrapper overflow-x-auto max-[600px]:hidden">
        <table className="usage-table w-full border-collapse text-sm tabular-nums [&_td]:border-b [&_td]:border-line [&_td]:px-2.5 [&_td]:py-3 [&_td]:text-left [&_td]:align-top [&_th]:border-b [&_th]:border-line [&_th]:px-2.5 [&_th]:py-3 [&_th]:text-left [&_th]:align-top [&_thead_th]:text-[0.8125rem] [&_thead_th]:font-medium [&_thead_th]:text-muted-text [&_tbody_th]:font-semibold">
          <caption className="sr-only">Recorded usage over {days} days</caption>
          <thead>
            <tr>
              <th scope="col">Assistant</th>
              <th scope="col">Sessions</th>
              <th scope="col">Tokens</th>
              <th scope="col">Reported cost</th>
              <th scope="col">Estimate</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.botId}>
                <th scope="row">{name(row.botId)}</th>
                <td>{row.sessions}</td>
                <td>
                  {row.inputTokens.toLocaleString()} input
                  <br />
                  {!!row.cachedInputTokens && (
                    <>
                      {row.cachedInputTokens.toLocaleString()} cached
                      <br />
                    </>
                  )}
                  {row.outputTokens.toLocaleString()} output
                </td>
                <td>{reported(row)}</td>
                <td>{cost(row.estimatedCost)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="usage-stack hidden max-[600px]:block">
        {rows.map((row) => (
          <article
            className="automation-row border-b border-line py-3.5 [overflow-wrap:anywhere] [&>strong]:text-[0.9375rem] [&_p:not(.form-error)]:my-0.5 [&_p:not(.form-error)]:text-sm [&_p:not(.form-error)]:leading-[1.6] [&_p:not(.form-error)]:text-muted-text"
            key={row.botId}
          >
            <strong>{name(row.botId)}</strong>
            <p>
              {row.sessions} {row.sessions === 1 ? "session" : "sessions"} ·{" "}
              {row.inputTokens.toLocaleString()} input /{" "}
              {!!row.cachedInputTokens && `${row.cachedInputTokens.toLocaleString()} cached / `}
              {row.outputTokens.toLocaleString()} output tokens
            </p>
            <p>
              Reported cost: {reported(row)} · Estimate: {cost(row.estimatedCost)}
            </p>
          </article>
        ))}
      </div>
    </>
  );
}
