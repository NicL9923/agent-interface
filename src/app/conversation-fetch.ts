import { HISTORY_PAGE_TURNS } from "../shared/history";
import { firstQuery, pageQuery, type PageQuery } from "./conversation-page";
import type { ScrollMode } from "./scroll-follow";

export type FetchIntent =
  | { kind: "latest" }
  | { kind: "anchor"; messageId: string; navigation: number }
  | { kind: "earlier"; whole?: boolean };

export type ActiveFetch = {
  intent: FetchIntent;
  ask: number;
  navigation: number;
  fromStart: boolean;
  query: PageQuery;
};

export type FetchState = {
  active: ActiveFetch | null;
  queued: FetchIntent | null;
  asks: number;
  navigation: number;
  start: string | undefined;
  cachedStart: string | undefined;
  earlierFailed: boolean;
  gone: boolean;
};

export type FetchEvent =
  | { type: "request_latest" }
  | { type: "request_earlier" }
  | { type: "request_anchor"; messageId: string }
  | { type: "begin"; scrollMode: ScrollMode }
  | { type: "complete_dropped_boot" }
  | { type: "complete_superseded" }
  | { type: "complete_prepend_missed" }
  | { type: "complete_prepend_ok"; firstMessageId?: string | undefined }
  | { type: "complete_cached_slid" }
  | {
      type: "complete_full_ok";
      firstMessageId?: string | undefined;
      needsReload?: boolean | undefined;
    }
  | { type: "complete_failed" }
  | { type: "complete_gone" };

export function initialFetchState({
  opening,
  cachedStart,
}: {
  opening?: string | undefined;
  cachedStart?: string | undefined;
}): FetchState {
  const navigation = opening ? 1 : 0;
  return {
    active: null,
    queued: opening ? { kind: "anchor", messageId: opening, navigation } : { kind: "latest" },
    asks: 1,
    navigation,
    start: opening,
    cachedStart,
    earlierFailed: false,
    gone: false,
  };
}

/**
 * Derives the UI's earlier-page indicator purely from active/queued fetch intent, so an
 * earlier load that is superseded or finishes via any branch can never leave `loading` stuck.
 */
export function earlierState(state: FetchState): { loading: boolean; failed: boolean } {
  const loading =
    (state.active?.intent.kind === "earlier" && state.active.navigation === state.navigation) ||
    state.queued?.kind === "earlier";
  return { loading, failed: !loading && state.earlierFailed };
}

/** Pure transition reducer for conversation page fetches, pagination, and anchor navigation. */
export function transitionFetch(state: FetchState, event: FetchEvent): FetchState {
  switch (event.type) {
    case "request_latest": {
      if (state.gone) return state;
      return {
        ...state,
        asks: state.asks + 1,
        queued: state.queued ?? { kind: "latest" },
      };
    }
    case "request_earlier": {
      if (state.gone) return state;
      const activeEarlier =
        state.active?.intent.kind === "earlier" && state.active.navigation === state.navigation;
      if (activeEarlier || state.queued?.kind === "earlier") return state;
      if (state.queued?.kind === "anchor") return state;
      return {
        ...state,
        asks: state.asks + 1,
        queued: { kind: "earlier" },
        earlierFailed: false,
      };
    }
    case "request_anchor": {
      if (state.gone) return state;
      const navigation = state.navigation + 1;
      return {
        ...state,
        asks: state.asks + 1,
        navigation,
        start: event.messageId,
        queued: { kind: "anchor", messageId: event.messageId, navigation },
        earlierFailed: false,
      };
    }
    case "begin": {
      if (state.gone || state.active || !state.queued) return state;
      const intent = state.queued;
      let effectiveStart: string | undefined;
      let fromStart: boolean;
      let query: PageQuery;

      if (intent.kind === "anchor") {
        effectiveStart = intent.messageId;
        fromStart = true;
        query = pageQuery({ start: intent.messageId });
      } else if (intent.kind === "earlier") {
        effectiveStart =
          state.start ?? (event.scrollMode !== "follow" ? state.cachedStart : undefined);
        fromStart = !!effectiveStart;
        query = pageQuery(
          effectiveStart
            ? intent.whole
              ? { start: effectiveStart, turns: HISTORY_PAGE_TURNS }
              : { before: effectiveStart, turns: HISTORY_PAGE_TURNS }
            : { turns: HISTORY_PAGE_TURNS * 2 },
        );
      } else {
        effectiveStart =
          state.start ?? (event.scrollMode !== "follow" ? state.cachedStart : undefined);
        fromStart = !!effectiveStart;
        query = effectiveStart ? pageQuery({ start: effectiveStart }) : firstQuery;
      }

      return {
        ...state,
        start: effectiveStart,
        active: {
          intent,
          ask: state.asks,
          navigation: state.navigation,
          fromStart,
          query,
        },
        queued: null,
      };
    }
    case "complete_dropped_boot": {
      if (!state.active) return state;
      const { active } = state;
      const keepEarlier =
        active.intent.kind === "earlier" &&
        active.navigation === state.navigation &&
        state.queued?.kind !== "anchor";
      return {
        ...state,
        active: null,
        queued: keepEarlier ? active.intent : (state.queued ?? { kind: "latest" }),
      };
    }
    case "complete_superseded": {
      if (!state.active) return state;
      const fallback: FetchIntent = state.start
        ? { kind: "anchor", messageId: state.start, navigation: state.navigation }
        : { kind: "latest" };
      return {
        ...state,
        active: null,
        queued: state.queued ?? fallback,
        earlierFailed: false,
      };
    }
    case "complete_prepend_missed": {
      if (!state.active) return state;
      if (state.queued?.kind === "anchor") {
        return { ...state, active: null };
      }
      return {
        ...state,
        active: null,
        queued: { kind: "earlier", whole: true },
      };
    }
    case "complete_prepend_ok": {
      if (!state.active) return state;
      return {
        ...state,
        active: null,
        start: event.firstMessageId ?? state.start,
        earlierFailed: false,
      };
    }
    case "complete_cached_slid": {
      if (!state.active) return state;
      if (state.queued?.kind === "anchor") {
        return { ...state, active: null };
      }
      const followUp: FetchIntent =
        state.active.intent.kind === "earlier"
          ? { kind: "earlier", whole: true }
          : { kind: "latest" };
      return {
        ...state,
        active: null,
        start: state.cachedStart,
        queued: followUp,
      };
    }
    case "complete_full_ok": {
      if (!state.active) return state;
      return {
        ...state,
        active: null,
        start: event.firstMessageId,
        queued: event.needsReload && !state.queued ? { kind: "latest" } : state.queued,
        earlierFailed: state.active.intent.kind === "earlier" ? false : state.earlierFailed,
      };
    }
    case "complete_failed": {
      if (!state.active) return state;
      return {
        ...state,
        active: null,
        earlierFailed: state.active.intent.kind === "earlier" ? true : state.earlierFailed,
      };
    }
    case "complete_gone":
      return {
        ...state,
        active: null,
        queued: null,
        gone: true,
        earlierFailed: false,
      };
  }
}
