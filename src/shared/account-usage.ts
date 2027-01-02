/**
 * Subscription limits and credits for the provider accounts the household's assistants run on.
 * The server reads them from each provider (src/server/provider-usage.ts) and adds which assistants
 * share each account.
 */

/** One allowance, such as a 5-hour session or a weekly limit. */
export interface UsageWindow {
  label: string;
  /** 0 to 100, or null when the provider did not say. */
  usedPercent: number | null;
  resetsAt: string | null;
  detail: string | null;
  /** `model`: the limit stops one model family (Opus week), never the whole account. */
  scope: "account" | "model";
}

/** What the server reads for one provider account. */
export interface AccountSnapshot {
  /** One-way digest of the provider and the credential. Never the credential. */
  key: string;
  provider: string;
  plan: string | null;
  title: string;
  fetchedAt: string;
  windows: UsageWindow[];
  details: string[];
  unavailableReason: string | null;
  /** ChatGPT resets the person can spend to restore the session and weekly limits now. */
  bankedResets: number;
  /** One-way digest of the account the provider identified, so two credentials for one account show once. */
  identity: string | null;
  /** A failed read worth trying again soon, rather than an answer to keep. */
  transient?: boolean;
}

/** An account as the app shows it: the snapshot, and the visible assistants that use it. */
export interface UsageAccount extends Omit<AccountSnapshot, "identity" | "transient"> {
  botIds: string[];
  /** Every assistant listed uses it only after its main provider fails. */
  fallbackOnly: boolean;
}

export interface AccountUsageOverview {
  accounts: UsageAccount[];
  /** Assistants whose accounts could not be listed. */
  unavailableBots: string[];
  /**
   * Present and true when some account shows its last kept read while the server asks the provider
   * again; reading again shortly gets the new one. Absent otherwise.
   */
  refreshing?: true;
}

/** The most-used limit that stops the whole account, else any limit; null when none reports a percentage. */
export function tightestWindow(account: Pick<UsageAccount, "windows">): UsageWindow | null {
  const known = account.windows.filter((window) => window.usedPercent !== null);
  const pool = known.some((window) => window.scope === "account")
    ? known.filter((window) => window.scope === "account")
    : known;
  return pool.reduce<UsageWindow | null>(
    (worst, window) => (worst && worst.usedPercent! >= window.usedPercent! ? worst : window),
    null,
  );
}

/** Bars warn at half used and alarm at 80% used. */
export function usageLevel(usedPercent: number): "ok" | "warn" | "alarm" {
  return usedPercent >= 80 ? "alarm" : usedPercent >= 50 ? "warn" : "ok";
}

const names: Record<string, string> = {
  "openai-codex": "ChatGPT",
  openai: "OpenAI",
  anthropic: "Claude",
  openrouter: "OpenRouter",
  nous: "Nous Portal",
  "opencode-zen": "OpenCode Zen",
  google: "Gemini",
  gemini: "Gemini",
  antigravity: "Antigravity",
  xai: "Grok",
};
/** The account's name as people know it: ChatGPT for `openai-codex`, else the slug in words. */
export function accountName(provider: string) {
  return (
    names[provider] ??
    provider
      .split(/[-_]/)
      .filter(Boolean)
      .map((word) => (word[0]?.toUpperCase() ?? "") + word.slice(1))
      .join(" ")
  );
}

/** Maps a native harness and optional credential vendor to its display provider slug. */
export function harnessProvider(harness: string, vendor?: string): string {
  if (harness === "codex") return "openai-codex";
  if (harness === "claude-code" || harness === "claude") return "anthropic";
  if (harness === "grok") return "xai";
  if (harness === "antigravity" || harness === "agy") return "antigravity";
  if (harness === "opencode") return "openrouter";
  if (harness === "pi") return vendor && vendor !== "custom" ? vendor : "pi";
  return vendor && vendor !== "custom" ? vendor : harness;
}

/** "Resets in 3 hr 20 min" within a day, else the weekday and time it resets. */
export function resetPhrase(resetsAt: string, now = Date.now(), locale?: string) {
  const at = Date.parse(resetsAt);
  if (Number.isNaN(at)) return "";
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return "Resets any moment";
  if (minutes < 60) return `Resets in ${minutes} min`;
  if (minutes < 24 * 60)
    return `Resets in ${Math.floor(minutes / 60)} hr${minutes % 60 ? ` ${minutes % 60} min` : ""}`;
  return `Resets ${new Intl.DateTimeFormat(locale, { weekday: "short", hour: "numeric", minute: "2-digit" }).format(at)}`;
}

/** Secondary line under a usage window bar: reset timing, provider detail, or both joined by ` · `. */
export function windowSubtitle(
  resetsAt: string | null | undefined,
  detail: string | null | undefined,
  now?: Date | number,
  locale?: string,
): string | undefined {
  const nowMs = now instanceof Date ? now.getTime() : (now ?? Date.now());
  const when = resetsAt ? resetPhrase(resetsAt, nowMs, locale) : "";
  const trimmedDetail = detail?.trim() ?? "";
  const text = [when, trimmedDetail].filter(Boolean).join(" · ");
  return text || undefined;
}

/** One line for the profile menu: the account closest to a limit, or nothing to report. */
export function usageSummary(accounts: UsageAccount[]) {
  const ranked = accounts
    .map((account) => ({ account, window: tightestWindow(account) }))
    .filter((row) => row.window)
    .sort((a, b) => b.window!.usedPercent! - a.window!.usedPercent!);
  const top = ranked[0];
  return top
    ? `${accountName(top.account.provider)} · ${Math.round(top.window!.usedPercent!)}% of ${top.window!.label.toLowerCase()}`
    : null;
}
