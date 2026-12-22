import { useMemo, useState } from "react";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuSubmenu,
  ContextMenuSubmenuContent,
  ContextMenuSubmenuTrigger,
} from "../components/ui/context-menu";
import { Icon } from "../components/Icon";
import type { Bot, Preferences } from "../shared/types";
import { sectionOf } from "./preferences-editing";

export type BotMenuPopupProps = {
  bot: Bot;
  preferences: Preferences;
  onPin: () => void;
  onSettings: () => void;
  onMove: (sectionId: string | null) => void;
  onNewSection: () => void;
  /** The row asking, and where: the pointer or finger, or 0 and 0 for the menu key. */
  request: { row: HTMLElement; x: number; y: number };
};

const BOT_MENU_CLASS =
  "bot-menu z-20 min-w-[200px] rounded-[14px] border border-line bg-raised p-1.5 focus-visible:outline-2 focus-visible:outline-brand focus-visible:outline-offset-2 [&_[data-highlighted]]:bg-accent-soft [&_[data-highlighted]]:text-brand [&_[data-popup-open]]:bg-accent-soft [&_[data-popup-open]]:text-brand [&_[data-slot='menu-separator']]:mx-2 [&_[data-slot='menu-separator']]:my-1.5 [&_[data-slot='menu-separator']]:h-px [&_[data-slot='menu-separator']]:bg-line [&_.menu-check]:inline-grid [&_.menu-check]:w-4 [&_.menu-check]:place-items-center [&_.menu-check]:font-[650] [&_.menu-check]:text-brand [&_button]:flex [&_button]:min-h-[44px] [&_button]:w-full [&_button]:items-center [&_button]:gap-2.5 [&_button]:rounded-[10px] [&_button]:border-0 [&_button]:px-3 [&_button]:py-2.5 [&_button]:text-left [&_button]:text-sm";

/** One opening of the assistant's context menu. A new gesture mounts a new one. */
export function BotMenuPopup({
  bot,
  preferences,
  onPin,
  onSettings,
  onMove,
  onNewSection,
  request: { row, x, y },
}: BotMenuPopupProps) {
  const pinned = preferences.favorites.includes(bot.id);
  const current = sectionOf(preferences, bot.id)?.id ?? "";
  const [open, setOpen] = useState(true);
  const focusBack = useMemo(() => ({ current: row }), [row]);
  // Browsers may report the menu key without coordinates; anchor that menu to its row.
  const anchor = useMemo(
    () => (x || y ? { getBoundingClientRect: () => DOMRect.fromRect({ x, y }) } : row),
    [row, x, y],
  );

  return (
    // Never drawn: it hears what bubbles up through React from the menu and the page behind it.
    <span
      hidden
      onContextMenu={(event) => event.preventDefault()}
      // The release that ends the opening right click must not pick the item under the pointer.
      onMouseUpCapture={(event) => {
        if (Math.abs(event.clientX - x) <= 1 && Math.abs(event.clientY - y) <= 1)
          event.stopPropagation();
      }}
    >
      <ContextMenu open={open} onOpenChange={setOpen}>
        <ContextMenuContent
          className={BOT_MENU_CLASS}
          aria-label={bot.name}
          finalFocus={focusBack}
          positionerProps={{ collisionPadding: 12, anchor }}
        >
          {preferences.mainBotId !== bot.id && (
            <>
              <ContextMenuItem onClick={onPin}>
                <Icon name="pin" size={16} />
                {pinned ? "Unpin" : "Pin to top"}
              </ContextMenuItem>
              <ContextMenuSubmenu>
                <ContextMenuSubmenuTrigger>
                  <Icon name="folder" size={16} />
                  Move to section
                  <Icon
                    name="chevron"
                    size={14}
                    className="bot-menu-more ml-auto text-muted-text"
                  />
                </ContextMenuSubmenuTrigger>
                <ContextMenuSubmenuContent className={BOT_MENU_CLASS} aria-label="Home section">
                  <ContextMenuRadioGroup
                    value={current}
                    onValueChange={(value) => onMove(value ? String(value) : null)}
                  >
                    <ContextMenuRadioItem value="">None</ContextMenuRadioItem>
                    {preferences.sections.map((section) => (
                      <ContextMenuRadioItem key={section.id} value={section.id}>
                        {section.name}
                      </ContextMenuRadioItem>
                    ))}
                  </ContextMenuRadioGroup>
                  <ContextMenuSeparator />
                  <ContextMenuItem onClick={onNewSection}>
                    <Icon name="plus" size={16} />
                    New section…
                  </ContextMenuItem>
                </ContextMenuSubmenuContent>
              </ContextMenuSubmenu>
            </>
          )}
          <ContextMenuItem onClick={onSettings}>
            <Icon name="gear" size={16} />
            Assistant settings
          </ContextMenuItem>
        </ContextMenuContent>
      </ContextMenu>
    </span>
  );
}
