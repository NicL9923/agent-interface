import type { Message, Routine, ToolCall } from "./types.js";

export const SEARCH_QUERY_LIMIT = 200;
export const SEARCH_PAGE_SIZE = 20;
export const HISTORY_PAGE_SIZE = 100;
/** Incremental search waits this long after typing stops, and starts at this many characters. */
export const SEARCH_DEBOUNCE_MS = 300;
export const SEARCH_MIN_CHARS = 2;

/**
 * Where a hit sorts and the newest row its search could see, which the next page continues from.
 * The server's own: never sent to a client.
 */
export type SearchOrder = {
  rank: number;
  upTo?: number;
  /** Last row eligible in this ranking window. Absent in the first window and legacy cursors. */
  window?: number;
};
export type SearchCursor = SearchOrder & { time: string; seq: number };

export interface RoutineSearchOptions {
  userId: string;
  upTo: number;
  ownedBotIds: readonly string[];
  before?: { time: string; bot: string; seq: number; key: string };
}

export interface SearchHit {
  order?: SearchOrder;
  botId: string;
  botName: string;
  sessionId: string;
  title: string;
  snippet: string;
  seq?: number;
  messageId?: string;
  offset?: number;
  routineId?: string;
  resultId?: string;
  updatedAt?: string;
}
export interface HistoryPage {
  botId: string;
  sessionId: string;
  messages: Message[];
  offset: number;
  hasMore: boolean;
  nextAfterSeq?: number;
  targetMessageId?: string;
}
export interface SavedItem {
  id: string;
  botId: string;
  kind: "session" | "routine";
  sessionId?: string;
  routineId?: string;
  resultId?: string;
  messageId?: string;
  offset?: number;
  title: string;
  createdAt: string;
}
/** What started a model turn. Every metered turn records one. */
export const USAGE_SOURCES = [
  "chat",
  "group",
  "routine",
  "check-in",
  "brief",
  "learning",
  "handoff",
] as const;
export type UsageSource = (typeof USAGE_SOURCES)[number];
/** The sources nobody is waiting on. The monthly limit pauses these and nothing else. */
export const BACKGROUND_SOURCES = [
  "routine",
  "check-in",
  "brief",
  "learning",
] as const satisfies readonly UsageSource[];

export interface SourceUsage {
  source: UsageSource;
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  turns: number;
  /** The provider's estimate for the turns that gave one. */
  estimatedCost: number | null;
}

export interface BackgroundLimit {
  /** Fresh input plus output tokens a calendar month. Null is off, the default. */
  monthlyTokens: number | null;
  usedTokens: number;
  /** Why background work is paused now. */
  paused?: string;
  canChange: boolean;
}

export interface UsageSummary {
  botId: string;
  days: number;
  sessions: number;
  /** Input not read from the provider's cache. */
  inputTokens: number;
  /** Input read from the provider's cache. Absent on older servers. */
  cachedInputTokens?: number;
  outputTokens: number;
  /** Absent on older servers. */
  bySource?: SourceUsage[];
  actualCost: number | null;
  estimatedCost: number | null;
  partial: boolean;
  notice: string;
}
export interface AutomationOverview {
  /** The window used to calculate usage. Absent on older servers. */
  days?: number;
  routines: Routine[];
  usage: UsageSummary[];
  unavailableBots: string[];
  /** Absent on older servers. */
  backgroundLimit?: BackgroundLimit;
}
export function receipt(call: ToolCall) {
  let result: unknown = call.result;
  if (typeof result === "string") {
    try {
      result = JSON.parse(result);
    } catch {
      /* Preserve the owner's actual text. */
    }
  }
  const data = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
  const failed =
    call.status === "failed" ||
    data.success === false ||
    data.ok === false ||
    !!data.error ||
    (typeof data.exit_code === "number" && data.exit_code !== 0);
  const label = failed
    ? "Tool failed"
    : call.status === "running"
      ? "Action in progress"
      : data.success === true || data.ok === true
        ? "Tool reported success"
        : "Tool finished";
  const text =
    call.error ||
    (typeof call.result === "string"
      ? call.result
      : call.result === undefined
        ? "The tool did not report an outcome."
        : JSON.stringify(call.result, null, 2));
  const links = Object.entries(data)
    .filter(
      ([key, value]) =>
        /^(url|html_url|web_url|link)$/.test(key) &&
        typeof value === "string" &&
        /^https?:\/\//i.test(value),
    )
    .map(([, value]) => String(value));
  return { label, failed, text, links };
}

/** Keep unfamiliar statuses visible rather than guessing their outcome. */
export function routineResultLabel(status: string): string {
  const labels: Record<string, string> = {
    ok: "Succeeded",
    success: "Succeeded",
    succeeded: "Succeeded",
    error: "Failed",
    failed: "Failed",
    delivery_failed: "Delivery failed",
    running: "Running",
    pending: "Pending",
    skipped: "Skipped",
    cancelled: "Canceled",
    missed: "Didn't run",
  };
  return (Object.hasOwn(labels, status) ? labels[status] : undefined) ?? status;
}
