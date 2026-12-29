import type { BackgroundLimit, SourceUsage, UsageSource, UsageSummary } from "../shared/discovery";
import { NativeSelect } from "./ui/native-select";

const SOURCE_LABELS: Record<UsageSource, string> = {
  chat: "Chat",
  group: "Group chats",
  routine: "Routines",
  "check-in": "Check-ins",
  brief: "Morning brief",
  learning: "Learning and memory",
  handoff: "Between assistants",
};

const LIMIT_CHOICES = [1_000_000, 5_000_000, 20_000_000, 50_000_000];

/** Tokens across the listed assistants by what started the work, most used first. */
function totalsBySource(rows: UsageSummary[]) {
  const totals = new Map<UsageSource, Omit<SourceUsage, "turns" | "estimatedCost">>();
  for (const row of rows)
    for (const item of row.bySource ?? []) {
      const total = totals.get(item.source);
      totals.set(item.source, {
        source: item.source,
        inputTokens: item.inputTokens + (total?.inputTokens ?? 0),
        cachedInputTokens: item.cachedInputTokens + (total?.cachedInputTokens ?? 0),
        outputTokens: item.outputTokens + (total?.outputTokens ?? 0),
      });
    }
  return [...totals.values()].sort(
    (a, b) => b.inputTokens + b.outputTokens - a.inputTokens - a.outputTokens,
  );
}

export function UsageBySource({ rows }: { rows: UsageSummary[] }) {
  const totals = totalsBySource(rows);
  if (!totals.length) return null;
  return (
    <>
      <h3 className="mt-4 mb-1 text-sm font-semibold">Where it went</h3>
      <ul className="usage-sources m-0 list-none p-0 text-sm tabular-nums">
        {totals.map((total) => (
          <li
            key={total.source}
            className="flex flex-wrap justify-between gap-x-4 border-b border-line py-2"
          >
            <span>{SOURCE_LABELS[total.source] ?? total.source}</span>
            <span className="text-muted-text">
              {total.inputTokens.toLocaleString()} input, {total.cachedInputTokens.toLocaleString()}{" "}
              cached, {total.outputTokens.toLocaleString()} output
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

export function BackgroundLimitControl({
  limit,
  busy,
  onChange,
}: {
  limit: BackgroundLimit;
  busy: boolean;
  onChange: (monthlyTokens: number | null) => void;
}) {
  const { monthlyTokens, usedTokens, paused, canChange } = limit;
  if (!canChange && monthlyTokens === null) return null;
  const choices =
    monthlyTokens === null || LIMIT_CHOICES.includes(monthlyTokens)
      ? LIMIT_CHOICES
      : [...LIMIT_CHOICES, monthlyTokens].sort((a, b) => a - b);
  return (
    <>
      <h3 className="mt-4 mb-1 text-sm font-semibold">Monthly limit for background work</h3>
      {paused && (
        <p role="status" className="form-error">
          {paused}
        </p>
      )}
      <p className="muted discovery-hint mt-1 mb-2">
        Pauses routines, check-ins, the morning brief and learning once they use this many tokens in
        a month. Chats and Run now stay available. Run now counts toward this limit and can pause
        scheduled work. Used this month: {usedTokens.toLocaleString()} tokens.
      </p>
      {canChange ? (
        <NativeSelect
          className="min-h-11"
          aria-label="Monthly limit for background work"
          value={monthlyTokens === null ? "" : String(monthlyTokens)}
          disabled={busy}
          onChange={(event) => onChange(event.target.value ? Number(event.target.value) : null)}
        >
          <option value="">No limit</option>
          {choices.map((value) => (
            <option key={value} value={value}>
              {value.toLocaleString()} tokens
            </option>
          ))}
        </NativeSelect>
      ) : (
        <p className="text-sm">{monthlyTokens!.toLocaleString()} tokens a month</p>
      )}
    </>
  );
}
