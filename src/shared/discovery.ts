import type { Message, Routine, ToolCall } from "./types.js";

export const SEARCH_QUERY_LIMIT = 200;
export const SEARCH_PAGE_SIZE = 20;
export const HISTORY_PAGE_SIZE = 100;
/** Incremental search waits this long after typing stops, and starts at this many characters. */
export const SEARCH_DEBOUNCE_MS = 300;
export const SEARCH_MIN_CHARS = 2;

export interface SearchHit {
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
export interface UsageSummary {
  botId: string;
  days: number;
  sessions: number;
  inputTokens: number;
  outputTokens: number;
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
  return Object.hasOwn(labels, status) ? labels[status] : status;
}
