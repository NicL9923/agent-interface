import { useEffect, useRef } from "react";
import { Dialog } from "./ui/dialog";
import { Button } from "./ui/button";
import { FormMessage } from "./ui/form-message";
import { Icon } from "./Icon";
import { ProviderIcon } from "./ProviderIcon";
import { When, useMinute } from "./When";
import { request } from "../client-api";
import { routeUrl } from "../shared/api";
import { useAction } from "../app/use-action";
import { useResource } from "../app/use-resource";
import type { Bot } from "../shared/types";
import type { UsageAccount, UsageWindow } from "../shared/account-usage";
import { accountName, usageLevel, windowSubtitle } from "../shared/account-usage";
import { cn } from "../lib/utils";

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

/** How long after an answer the server is still replacing the panel reads again, quietly. */
export const USAGE_FOLLOW_MS = 2_500;
/** Follow-up reads per open before the panel settles for the answer it has; Refresh still asks. */
export const USAGE_FOLLOW_LIMIT = 4;

/** Plan limits and credits for the accounts behind the assistants this person can see. */
export function UsagePanel({ bots, onClose }: { bots: Bot[]; onClose: () => void }) {
  const usage = useResource(routeUrl("GET /usage/accounts", {}), {
    load: (_, signal) => request("GET /usage/accounts", { signal }),
  });
  const refreshing = useAction();
  const refresh = () =>
    refreshing.run(async ({ current }) => {
      const next = await request("GET /usage/accounts", { query: { refresh: "1" } });
      if (current()) usage.setData(next);
    });
  // The server answers at once from its last read while it asks the providers again, and says so. The
  // panel shows that answer and reads again shortly, without a spinner, until the new one arrives.
  const updating = usage.data?.refreshing === true;
  const follows = useRef(0);
  const { setData } = usage;
  useEffect(() => {
    if (!updating) {
      follows.current = 0;
      return;
    }
    if (follows.current >= USAGE_FOLLOW_LIMIT) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      follows.current++;
      request("GET /usage/accounts", { signal: controller.signal }).then(setData, () => {
        /* The answer shown stays; Refresh asks again. */
      });
    }, USAGE_FOLLOW_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [usage.data, updating, setData]);
  const accounts = usage.data?.accounts ?? [];
  const newest = accounts
    .map((row) => row.fetchedAt)
    .sort()
    .at(-1);
  const name = (id: string) => bots.find((bot) => bot.id === id)?.name;
  return (
    <Dialog
      className="usage-panel max-h-[calc(100dvh-40px)] w-[min(640px,calc(100vw-max(16px,env(safe-area-inset-left))-max(16px,env(safe-area-inset-right))))] overflow-auto rounded-[24px] border border-line bg-raised p-[26px] text-ink shadow-[0_24px_90px_#14201926] backdrop:bg-[#14201955]"
      aria-labelledby="usage-title"
      onCancel={onClose}
      onClose={onClose}
    >
      <header className="usage-header flex items-start justify-between gap-3">
        <div>
          <p className="eyebrow">Your household's accounts</p>
          <h2 id="usage-title" className="mt-1 mb-2">
            Usage
          </h2>
        </div>
        <Button className="icon-button" aria-label="Close usage" onClick={onClose}>
          <Icon name="close" />
        </Button>
      </header>
      <p className="muted usage-intro m-0 max-w-[58ch] text-sm">
        Plan limits and credits for the accounts your assistants use, as each provider reports them.
      </p>
      <div className="usage-toolbar my-4 flex items-center justify-between gap-3 text-sm">
        <span className="muted" role="status">
          {usage.loading && !usage.data ? (
            "Reading your accounts…"
          ) : newest ? (
            <>
              Updated <When value={newest} inline />
              {updating && " · Checking for newer numbers…"}
            </>
          ) : (
            ""
          )}
        </span>
        <Button
          className="inline-flex min-h-9 shrink-0 items-center gap-1.5 px-3 py-[7px] text-[0.8125rem]"
          disabled={refreshing.busy || usage.loading}
          onClick={() => void refresh()}
        >
          <Icon name="refresh" size={16} className={refreshing.busy ? "spin" : undefined} />
          Refresh
        </Button>
      </div>
      {(usage.error || refreshing.error) && (
        <FormMessage tone="error">{usage.error || refreshing.error}</FormMessage>
      )}
      {usage.data && !accounts.length && (
        <p className="usage-empty mt-4 text-sm">
          None of your assistants uses an account that reports limits yet.
        </p>
      )}
      <div className="usage-accounts grid gap-3">
        {accounts.map((account) => (
          <AccountCard
            key={account.key}
            account={account}
            names={account.botIds.map(name).filter((value): value is string => !!value)}
          />
        ))}
      </div>
      {!!usage.data?.unavailableBots.length && (
        <p className="muted usage-unavailable mt-4 text-sm" role="status">
          Usage unavailable for {plural(usage.data.unavailableBots.length, "assistant")}.
        </p>
      )}
    </Dialog>
  );
}

function AccountCard({ account, names }: { account: UsageAccount; names: string[] }) {
  const title = accountName(account.provider);
  return (
    <article
      className="usage-card min-w-0 rounded-2xl border border-line p-[18px]"
      aria-label={title}
    >
      <div className="usage-card-heading flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <h3 className="m-0 flex flex-wrap items-center gap-2 text-base">
          <ProviderIcon provider={account.provider} size={18} />
          {title}
          {account.plan && (
            <span className="usage-plan rounded-full bg-accent-soft px-2 py-0.5 text-[0.8125rem] font-semibold text-brand">
              {account.plan}
            </span>
          )}
        </h3>
        {account.fallbackOnly && (
          <span className="usage-tag rounded-full bg-rail px-2 py-0.5 text-[0.8125rem] font-semibold text-muted-text">
            Fallback
          </span>
        )}
      </div>
      {account.windows.length > 0 && (
        <ul className="usage-windows mt-4 mb-1.5 grid list-none gap-3.5 p-0">
          {(() => {
            const counts = new Map<string, number>();
            return account.windows.map((window) => {
              const seen = counts.get(window.label) ?? 0;
              counts.set(window.label, seen + 1);
              return <Allowance key={`${window.label}:${seen}`} window={window} />;
            });
          })()}
        </ul>
      )}
      {(() => {
        const counts = new Map<string, number>();
        return account.details.map((line) => {
          const seen = counts.get(line) ?? 0;
          counts.set(line, seen + 1);
          return (
            <p
              key={`${line}:${seen}`}
              className="usage-detail mt-2 mb-0 text-sm text-ink [overflow-wrap:anywhere]"
            >
              {line}
            </p>
          );
        });
      })()}
      {account.unavailableReason && (
        <p className="usage-detail muted mt-2 mb-0 text-sm text-muted-text [overflow-wrap:anywhere]">
          {account.unavailableReason}
        </p>
      )}
      {names.length > 0 && (
        <p className="usage-users mt-3 mb-0 text-[0.8125rem] text-muted-text">
          Used by {names.join(", ")}
        </p>
      )}
    </article>
  );
}

function Allowance({ window }: { window: UsageWindow }) {
  const minute = useMinute();
  const used = window.usedPercent;
  const level = used === null ? undefined : usageLevel(used);
  const subtitle = windowSubtitle(window.resetsAt, window.detail, new Date(minute * 60_000));
  return (
    <li className="usage-window" data-level={level}>
      <div className="usage-window-row flex justify-between gap-3 text-sm">
        <span>{window.label}</span>
        <strong className={cn("font-semibold tabular-nums", level === "alarm" && "text-danger")}>
          {used === null ? "Not reported" : `${Math.round(used)}% used`}
        </strong>
      </div>
      {used !== null && (
        <div
          className="usage-bar mt-1.5 h-2 overflow-hidden rounded-full bg-rail"
          role="meter"
          aria-label={window.label}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(used)}
          aria-valuetext={`${Math.round(used)}% used`}
        >
          <span
            className={cn(
              "block h-full rounded-[inherit] bg-brand motion-safe:transition-[width] motion-safe:duration-300 motion-safe:ease-out",
              level === "warn" && "bg-attention",
              level === "alarm" && "bg-danger",
            )}
            style={{ width: `${used}%` }}
          />
        </div>
      )}
      {subtitle && (
        <small className="mt-1 block text-[0.8125rem] text-muted-text">{subtitle}</small>
      )}
    </li>
  );
}
