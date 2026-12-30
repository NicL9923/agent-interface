import { Button } from "../components/ui/button";
import { Icon } from "../components/Icon";
import type { Bootstrap } from "../shared/types";
import { usageSummary } from "../shared/account-usage";
import { useResource } from "./use-resource";
import { request } from "../client-api";
import { routeUrl } from "../shared/api";
import { useMenu } from "./use-menu";

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0])
    .join("")
    .toUpperCase() || "?";

/**
 * The person's own avatar, with the connection dot, opens their profile menu: who is signed in, how
 * close the household's accounts are to their limits, Settings and Sign out.
 */
export function AccountMenu({
  user,
  status,
  disabled = false,
  onUsage,
  onSettings,
  onSignOut,
}: {
  user: Bootstrap["user"];
  status: "connected" | "reconnecting" | "offline";
  /** Shown but closed, as before bootstrap answers: every item in it needs the server. */
  disabled?: boolean;
  onUsage: () => void;
  onSettings: () => void;
  onSignOut: () => void;
}) {
  const { open, setOpen, wrap, trigger, menuId, keys, choose } = useMenu();
  // Read once the menu first opens; the server keeps one answer for a minute, so reopening is cheap.
  const usage = useResource(routeUrl("GET /usage/accounts", {}), {
    load: (_, signal) => request("GET /usage/accounts", { signal }),
    enabled: open,
  });
  const summary = usage.data
    ? (usageSummary(usage.data.accounts) ?? "No limits reported")
    : "Plans, limits and credits";
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Delegates Escape/Tab/Arrow/Home/End keys from the nested menu trigger and menu items.
    <span className="home-new account-menu relative inline-flex" ref={wrap} onKeyDown={keys}>
      <Button
        ref={trigger}
        className="home-account relative grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border-0 bg-accent-soft p-0 text-[0.9375rem] font-[650] tracking-[0.3px] text-brand hover:enabled:bg-accent-soft hover:enabled:brightness-[0.97] has-[img]:bg-transparent [&_img]:h-full [&_img]:w-full [&_img]:rounded-full [&_img]:object-cover"
        aria-label={user.picture ? "Account" : `${initials(user.name)} Account`}
        title="Account"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        {user.picture ? (
          <img src={user.picture} alt="" referrerPolicy="no-referrer" />
        ) : (
          initials(user.name)
        )}
        <span
          className={`home-status home-status-${status} absolute -right-px -bottom-px h-[13px] w-[13px] rounded-full shadow-[0_0_0_3px_var(--rail)] phone:shadow-[0_0_0_3px_var(--surface)] ${status === "reconnecting" ? "bg-attention" : status === "offline" ? "bg-muted-text" : "bg-brand"}`}
          aria-hidden="true"
        />
      </Button>
      {open && !disabled && (
        <div
          className="home-new-menu account-menu-list absolute top-[calc(100%+6px)] right-auto left-0 z-20 flex min-w-[240px] max-w-[min(320px,calc(100vw-32px))] flex-col rounded-[14px] border border-line bg-raised p-1.5 [&_button]:flex [&_button]:min-h-[44px] [&_button]:items-center [&_button]:gap-2.5 [&_button]:rounded-[10px] [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-3 [&_button]:py-2 [&_button]:text-left [&_button]:text-[0.9375rem] [&_button]:text-ink [&_button:disabled]:text-muted-text [&_button:focus-visible]:bg-accent-soft [&_button:focus-visible]:text-brand [&_button:hover:enabled]:bg-accent-soft [&_button:hover:enabled]:text-brand"
          id={menuId}
          role="menu"
          aria-label="Account"
        >
          <div
            className="account-menu-who mb-1 flex min-w-0 flex-col gap-0.5 border-b border-line px-3 pt-2 pb-2.5 [&_small]:p-0 [&_small]:text-[0.8125rem] [&_small]:text-muted-text [&_small]:[overflow-wrap:anywhere] [&_strong]:text-[0.9375rem]"
            role="presentation"
          >
            <strong>{user.name}</strong>
            <small>{user.email}</small>
          </div>
          <button type="button" role="menuitem" onClick={() => choose(onUsage)}>
            <Icon name="gauge" size={16} />
            <span className="account-menu-text flex flex-col gap-px [&_small]:p-0 [&_small]:text-[0.8125rem] [&_small]:text-muted-text [&_small]:[overflow-wrap:anywhere]">
              Usage<small>{summary}</small>
            </span>
          </button>
          <button type="button" role="menuitem" onClick={() => choose(onSettings)}>
            <Icon name="gear" size={16} />
            Settings
          </button>
          <button type="button" role="menuitem" onClick={() => choose(onSignOut)}>
            <Icon name="signout" size={16} />
            Sign out
          </button>
        </div>
      )}
    </span>
  );
}
