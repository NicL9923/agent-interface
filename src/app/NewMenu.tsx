import { useEffect } from "react";
import { Button } from "../components/ui/button";
import { Icon } from "../components/Icon";
import { useMenu } from "./use-menu";

/**
 * Home's + button. It opens a small menu of what can be made: an assistant, or a group chat
 * when the server can host one. Without the group choice there is nothing to pick from, so the
 * button makes an assistant at once.
 */
export function NewMenu({
  canGroup,
  groupHint,
  disabled = false,
  onNewBot,
  onNewGroup,
  onNewChannel,
}: {
  canGroup: boolean;
  groupHint?: string;
  disabled?: boolean;
  onNewBot: () => void;
  onNewGroup: () => void;
  onNewChannel?: () => void;
}) {
  const { open, setOpen, wrap, trigger, menuId, keys, choose } = useMenu();
  const hasMenu = canGroup || !!onNewChannel;
  useEffect(() => {
    if (!hasMenu) setOpen(false);
  }, [hasMenu, setOpen]);
  const roundButtonClass =
    "home-round relative grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border border-line bg-raised p-0 text-ink hover:enabled:bg-accent-soft aria-pressed:border-brand aria-pressed:bg-accent-soft";
  if (!hasMenu)
    return (
      <Button
        className={roundButtonClass}
        aria-label="New assistant"
        disabled={disabled}
        onClick={onNewBot}
      >
        <Icon name="plus" />
      </Button>
    );
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- Delegates Escape/Tab/Arrow/Home/End keys from the nested menu trigger and menu items.
    <span className="home-new relative inline-flex" ref={wrap} onKeyDown={keys}>
      <Button
        ref={trigger}
        className={roundButtonClass}
        aria-label="New"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        disabled={disabled}
        onClick={() => setOpen((value) => !value)}
      >
        <Icon name="plus" />
      </Button>
      {open && (
        <div
          className="home-new-menu absolute top-[calc(100%+6px)] right-0 z-20 flex min-w-[210px] flex-col rounded-[14px] border border-line bg-raised p-1.5 [&_button]:flex [&_button]:min-h-[44px] [&_button]:items-center [&_button]:gap-2.5 [&_button]:rounded-[10px] [&_button]:border-0 [&_button]:bg-transparent [&_button]:px-3 [&_button]:py-2 [&_button]:text-left [&_button]:text-[0.9375rem] [&_button]:text-ink [&_button:disabled]:text-muted-text [&_button:focus-visible]:bg-accent-soft [&_button:focus-visible]:text-brand [&_button:hover:enabled]:bg-accent-soft [&_button:hover:enabled]:text-brand [&_small]:px-3 [&_small]:pt-1 [&_small]:pb-2 [&_small]:text-[0.8125rem] [&_small]:leading-[1.4] [&_small]:text-muted-text"
          id={menuId}
          role="menu"
          aria-label="New"
        >
          <button type="button" role="menuitem" onClick={() => choose(onNewBot)}>
            <Icon name="plus" size={16} />
            New assistant
          </button>
          {onNewChannel && (
            <button type="button" role="menuitem" onClick={() => choose(onNewChannel)}>
              <Icon name="sparkle" size={16} />
              New topic channel
            </button>
          )}
          {canGroup && (
            <>
              <button
                type="button"
                role="menuitem"
                disabled={!!groupHint}
                onClick={() => choose(onNewGroup)}
              >
                <Icon name="groups" size={16} />
                New group chat
              </button>
              {groupHint && <small role="note">{groupHint}</small>}
            </>
          )}
        </div>
      )}
    </span>
  );
}
