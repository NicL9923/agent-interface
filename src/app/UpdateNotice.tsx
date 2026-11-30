import { Icon } from "../components/Icon";
import type { AppUpdate } from "./use-browser";

/** Says a newer WildBots build is ready until the person refreshes into it. */
export function UpdateNotice({ update }: { update: AppUpdate | null }) {
  if (!update) return null;
  return (
    <div
      className="app-update mb-3.5 flex shrink-0 items-center gap-2.5 rounded-[14px] border border-brand bg-accent-soft py-2.5 pr-2.5 pl-3.5 text-[0.8125rem] leading-[1.35] text-ink [&>svg]:shrink-0 [&>svg]:text-brand [&_button]:shrink-0 [&_button]:px-3.5 [&_button]:py-[7px] [&_button]:text-[0.8125rem] [&_span]:min-w-0 [&_span]:flex-1 [&_strong]:block"
      role="status"
    >
      <Icon name="upgrade" size={18} />
      <span>
        <strong>Update available</strong> Refresh to get the latest WildBots.
      </span>
      <button type="button" className="primary" disabled={update.applying} onClick={update.apply}>
        {update.applying ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );
}
