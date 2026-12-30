import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { ActivityState, Bootstrap, Preferences } from "../shared/types";
import type { GroupRoom } from "../shared/collaboration";
import { SEARCH_QUERY_LIMIT } from "../shared/discovery";
import { memberNames } from "./home-rooms";
import { Avatar, stateLabels } from "../components/Avatar";
import { Icon, type IconName } from "../components/Icon";
import { Dialog } from "../components/ui/dialog";
import { pinnedShortcutBots, rankItems, step, type PaletteItem } from "./palette";
import { formatCombo, shortcuts } from "./shortcuts";
import { isUnread, type ReadThrough } from "./unread";
import type { View } from "./view";
import { mainBot, pinnedBots } from "../shared/main-assistant";
import { imeKey } from "./ime";
import { cn } from "../lib/utils";
import { useStableCallback } from "./use-stable-callback";

type Command = PaletteItem & {
  icon: ReactNode;
  detail?: string | undefined;
  hint?: string | undefined;
  checked?: boolean | undefined;
} & (
    | { run: () => void; typed?: undefined }
    /** Ask and Search act on the typed words, which nothing else depends on. */
    | { typed: (query: string) => void; run?: undefined }
  );

/** The main assistant first, then pinned assistants in pin order, then everyone else as the server lists them. */
export function paletteBots(boot: Bootstrap) {
  const pinned = pinnedBots(boot.preferences, boot.bots);
  const pinnedIds = new Set(pinned.map((bot) => bot.id));
  return [...pinned, ...boot.bots.filter((bot) => !pinnedIds.has(bot.id))];
}

const themes: [Preferences["theme"], string][] = [
  ["light", "Light"],
  ["dark", "Dark"],
  ["system", "Follow device"],
];

const EMPTY_ROOMS: GroupRoom[] = [];

export function CommandPalette({
  boot,
  botId,
  rooms = EMPTY_ROOMS,
  onSelectRoom,
  onNewGroup,
  shownBotId,
  readThrough,
  connectionLost,
  onClose,
  onSelectBot,
  onView,
  onSearch,
  onSettings,
  onUsage,
  onNewBot,
  onTheme,
  onShortcuts,
  onFind,
  onAsk,
  onBrainDump,
  onNewChannel,
  onComputer,
  onIntegrations,
  onChooseMain,
  onOpenDiscoveryTab,
}: {
  boot: Bootstrap;
  botId: string;
  /** The household's group chats, which open like assistants do. */
  rooms?: GroupRoom[];
  onSelectRoom?: (id: string) => void;
  /** Absent when no group chat can be made right now. */
  onNewGroup?: () => void;
  shownBotId?: string;
  readThrough: ReadThrough;
  connectionLost: boolean;
  onClose: () => void;
  onSelectBot: (id: string) => void;
  onView: (view: View) => void;
  onSearch: (query: string) => void;
  onSettings: (
    destination?:
      | { kind: "following" }
      | { kind: "accounts" }
      | { kind: "section"; id: string }
      | { kind: "signout" },
  ) => void;
  onNewBot: () => void;
  onTheme: (theme: Preferences["theme"]) => void;
  onShortcuts: () => void;
  onUsage: () => void;
  /** Find in the open chat, when one is open. */
  onFind?: () => void;
  /** Puts the typed text in an assistant's draft: "Ask <main>…" targets the main assistant. */
  onAsk?: (botId: string, text: string) => void;
  onBrainDump?: () => void;
  onNewChannel?: () => void;
  onComputer?: () => void;
  onIntegrations?: () => void;
  onChooseMain?: () => void;
  onOpenDiscoveryTab?: (tab: "saved" | "automations") => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const shortcutOrder = useMemo(
    () => pinnedShortcutBots(boot.preferences, boot.bots, boot.channels).map((bot) => bot.id),
    [boot.preferences, boot.bots, boot.channels],
  );
  const channelMap = useMemo(
    () => new Map((boot.channels ?? []).map((ch) => [ch.botId, ch])),
    [boot.channels],
  );
  const main = mainBot(boot.preferences, boot.bots);
  const commands = useMemo<Command[]>(() => {
    const icon = (name: IconName) => (
      <span className="palette-icon relative grid h-[30px] w-[30px] shrink-0 place-items-center text-brand">
        <Icon name={name} size={18} />
      </span>
    );
    const bots = paletteBots(boot).map((bot): Command => {
      const activity: ActivityState = connectionLost ? "disconnected" : bot.activity;
      const working = !connectionLost && activity !== "idle" && activity !== "done";
      const unread = isUnread(bot, shownBotId, readThrough);
      const pin = shortcutOrder.indexOf(bot.id);
      const channel = channelMap.get(bot.id);
      return {
        id: `bot:${bot.id}`,
        group: channel ? "Channels" : "Assistants",
        label: channel ? `#${channel.topic}` : bot.name,
        keywords: [
          ...(bot.description ? [bot.description] : []),
          ...(channel ? ["channel", "topic", bot.name] : []),
        ],
        icon: (
          <span className="palette-avatar relative grid h-[30px] w-[30px] shrink-0 place-items-center text-brand">
            <Avatar
              avatar={bot.avatar}
              state={activity === "done" ? "idle" : activity}
              size={30}
              name={bot.name}
              reducedMotion
            />
            {unread && (
              <span className="unread-mark absolute top-[-1px] right-[-1px] h-2.5 w-2.5 rounded-full border-2 border-surface bg-brand" />
            )}
          </span>
        ),
        detail: working
          ? stateLabels[activity]
          : unread
            ? "Unread"
            : bot.id === botId
              ? "Open now"
              : bot === main
                ? "Main assistant"
                : channel
                  ? "Topic channel"
                  : undefined,
        hint:
          pin >= 0 && pin < 9
            ? formatCombo({ ...shortcuts.pinned, key: String(pin + 1) })
            : undefined,
        run: () => onSelectBot(bot.id),
      };
    });
    const groupChats = rooms.map((room): Command => ({
      id: `room:${room.room_id}`,
      group: "Group chats",
      label: room.name,
      keywords: [
        "group",
        "room",
        "discussion",
        ...room.members.map((member) => member.display_name || member.profile),
      ],
      icon: icon("groups"),
      detail: memberNames(room),
      run: () => onSelectRoom?.(room.room_id),
    }));
    return [
      ...bots,
      ...groupChats,
      {
        id: "view:today",
        group: "Go to",
        label: "Today",
        keywords: ["home", "schedule", "tasks", "triage"],
        icon: icon("today"),
        run: () => onView("today"),
      },
      {
        id: "view:outputs",
        group: "Go to",
        label: "Outputs",
        keywords: ["deliverables", "artifacts", "views", "drafts", "files", "make"],
        icon: icon("file-text"),
        run: () => onView("outputs"),
      },
      {
        id: "view:lists",
        group: "Go to",
        label: "Lists",
        keywords: ["groceries", "shopping", "household", "shared"],
        icon: icon("check"),
        run: () => onView("lists"),
      },
      {
        id: "view:find",
        group: "Go to",
        label: "Search & saved",
        keywords: ["find", "saved items", "automations"],
        icon: icon("search"),
        run: () => onView("find"),
      },
      ...(onOpenDiscoveryTab
        ? [
            {
              id: "view:saved",
              group: "Go to",
              label: "Saved items",
              keywords: ["bookmarks", "pins", "saved"],
              icon: icon("bookmark"),
              run: () => onOpenDiscoveryTab("saved"),
            },
            {
              id: "view:automations",
              group: "Go to",
              label: "Automations",
              keywords: ["routines", "schedules", "cron"],
              icon: icon("sparkle"),
              run: () => onOpenDiscoveryTab("automations"),
            },
          ]
        : []),
      ...(onComputer
        ? [
            {
              id: "action:computer",
              group: "Actions",
              label: "Household computer",
              keywords: ["desktop", "browser", "terminal", "vnc", "shared computer"],
              icon: icon("computer"),
              run: onComputer,
            },
          ]
        : []),
      ...(onIntegrations
        ? [
            {
              id: "action:integrations",
              group: "Actions",
              label: "Integrations & MCP",
              keywords: ["mcp", "api keys", "connections", "oauth", "google", "github"],
              icon: icon("plug"),
              run: onIntegrations,
            },
          ]
        : []),
      ...(onChooseMain
        ? [
            {
              id: "action:choose-main",
              group: "Actions",
              label: main ? "Change main assistant" : "Choose main assistant",
              keywords: ["main", "primary", "default", "check-ins", "morning brief"],
              icon: icon("star"),
              run: onChooseMain,
            },
          ]
        : []),
      ...(main && onBrainDump
        ? [
            {
              id: "action:brain-dump",
              group: "Actions",
              label: `Brain dump to ${main.name}`,
              keywords: ["capture", "triage", "voice", "notes", "dump"],
              icon: icon("sparkle"),
              run: onBrainDump,
            },
          ]
        : []),
      ...(main && onNewChannel
        ? [
            {
              id: "action:new-channel",
              group: "Actions",
              label: "New topic channel",
              keywords: ["channel", "topic", "thread", "project"],
              icon: icon("plus"),
              run: onNewChannel,
            },
          ]
        : []),
      ...(onFind
        ? [
            {
              id: "action:find",
              group: "Actions",
              label: "Find in chat",
              keywords: ["search this chat"],
              icon: icon("search"),
              hint: formatCombo(shortcuts.find),
              run: onFind,
            },
          ]
        : []),
      {
        id: "action:new",
        group: "Actions",
        label: "New assistant",
        keywords: ["create", "add"],
        icon: icon("plus"),
        run: onNewBot,
      },
      ...(onNewGroup
        ? [
            {
              id: "action:new-group",
              group: "Actions",
              label: "New group chat",
              keywords: ["create", "add", "room", "discussion"],
              icon: icon("groups"),
              run: onNewGroup,
            },
          ]
        : []),
      {
        id: "action:settings",
        group: "Actions",
        label: "Settings",
        keywords: ["preferences", "account", "notifications"],
        icon: icon("gear"),
        run: onSettings,
      },
      {
        id: "action:usage",
        group: "Actions",
        label: "Usage",
        keywords: ["limits", "credits", "quota", "subscription", "plan", "billing"],
        icon: icon("gauge"),
        run: onUsage,
      },
      {
        id: "action:shortcuts",
        group: "Actions",
        label: "Keyboard shortcuts",
        keywords: ["keys", "help"],
        icon: icon("keyboard"),
        hint: formatCombo(shortcuts.help),
        run: onShortcuts,
      },
      {
        id: "settings:accounts",
        group: "Settings",
        label: "Model accounts",
        keywords: ["codex", "claude", "provider", "subscription", "api key"],
        icon: icon("gear"),
        run: () => onSettings({ kind: "accounts" }),
      },
      {
        id: "settings:following",
        group: "Settings",
        label: "Following",
        icon: icon("gear"),
        run: () => onSettings({ kind: "following" }),
      },
      ...boot.preferences.sections.map((section) => ({
        id: `settings:section:${section.id}`,
        group: "Settings",
        label: `Home section: ${section.name}`,
        icon: icon("gear"),
        run: () => onSettings({ kind: "section", id: section.id }),
      })),
      {
        id: "settings:signout",
        group: "Settings",
        label: "Sign out",
        icon: icon("gear"),
        run: () => onSettings({ kind: "signout" }),
      },
      ...themes.map(([theme, name]): Command => ({
        id: `theme:${theme}`,
        group: "Appearance",
        label: `Appearance: ${name}`,
        keywords: [name, "theme", `${name} mode`],
        icon: icon(theme === "dark" ? "sparkle" : theme === "light" ? "sun" : "computer"),
        checked: (boot.preferences.theme || "system") === theme,
        run: () => onTheme(theme),
      })),
      // With a main assistant, typed words can go straight to it, ahead of searching for them.
      ...(main && onAsk
        ? [
            {
              id: "ask",
              group: "Ask",
              label: "",
              trailing: true,
              icon: icon("sparkle"),
              typed: (query: string) => onAsk(main.id, query.trim()),
            },
          ]
        : []),
      {
        id: "search",
        group: "Search",
        label: "",
        trailing: true,
        icon: icon("search"),
        typed: (query: string) => onSearch(query.trim()),
      },
    ];
  }, [
    boot,
    botId,
    rooms,
    onSelectRoom,
    onNewGroup,
    shownBotId,
    readThrough,
    connectionLost,
    shortcutOrder,
    channelMap,
    onSelectBot,
    onView,
    onNewBot,
    onSettings,
    onUsage,
    onShortcuts,
    onTheme,
    onSearch,
    onFind,
    main,
    onAsk,
    onBrainDump,
    onNewChannel,
    onComputer,
    onIntegrations,
    onChooseMain,
    onOpenDiscoveryTab,
  ]);
  const searching = !!query.trim();
  const results = useMemo(() => rankItems(query, commands), [query, commands]);
  const current = results[Math.min(active, results.length - 1)];
  const optionId = (command: Command) => `${listId}-${command.id.replace(/[^\w-]/g, "_")}`;
  const currentOptionId = current ? optionId(current) : undefined;
  useEffect(() => {
    if (currentOptionId)
      document.getElementById(currentOptionId)?.scrollIntoView?.({ block: "nearest" });
  }, [currentOptionId]);
  // Stable, so a keystroke renders only the rows whose label, highlight or group label changed.
  const choose = useStableCallback((command: Command | undefined) => {
    if (!command) return;
    onClose();
    if (command.typed) command.typed(query);
    else command.run();
  });
  const hover = useStableCallback((command: Command) => {
    const index = results.indexOf(command);
    if (index >= 0 && index !== active) setActive(index);
  });
  const option = (command: Command, index: number) => (
    <PaletteOption
      key={command.id}
      command={command}
      id={optionId(command)}
      label={
        command.id === "ask"
          ? `Ask ${main?.name}: "${query.trim()}"`
          : command.trailing
            ? `Search messages for "${query.trim()}"`
            : command.label
      }
      active={index === active}
      searching={searching}
      onHover={hover}
      onChoose={choose}
    />
  );
  // Unfiltered, the list keeps its groups; filtered, it is one ranked list naming each group.
  const groups = searching
    ? null
    : results.reduce<{ name: string; items: Command[]; startIndex: number }[]>(
        (all, command, position) => {
          const last = all.at(-1);
          if (last?.name === command.group) last.items.push(command);
          else all.push({ name: command.group, items: [command], startIndex: position });
          return all;
        },
        [],
      );
  return (
    <Dialog
      className="command-palette mx-auto mt-[12vh] mb-auto max-h-[min(560px,76dvh)] w-[min(600px,calc(100vw-32px))] overflow-hidden rounded-[18px] border border-line bg-surface p-0 text-ink backdrop:bg-[#101a1466] backdrop:backdrop-blur-[2px] open:flex open:flex-col motion-reduce:open:animate-none phone:inset-x-0 phone:top-auto phone:bottom-0 phone:m-0 phone:max-h-[calc(100dvh-max(24px,env(safe-area-inset-top)))] phone:w-full phone:max-w-none phone:rounded-t-[24px] phone:rounded-b-none phone:border-b-0 phone:[padding-bottom:env(safe-area-inset-bottom)]"
      aria-label="Command palette"
      initialFocus={() => input.current}
      onCancel={onClose}
      onClose={onClose}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="palette-search flex items-center gap-2.5 border-b border-line px-4 py-3 text-muted-text">
        <Icon name="search" size={18} />
        <input
          ref={input}
          className="flex-1 border-0 bg-transparent px-0 py-1.5 [font-size:max(16px,1rem)] focus-visible:outline-none"
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={current ? optionId(current) : undefined}
          aria-label="Search assistants and actions"
          placeholder="Search assistants and actions"
          value={query}
          maxLength={SEARCH_QUERY_LIMIT}
          autoComplete="off"
          spellCheck={false}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (imeKey(event.nativeEvent)) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setActive((value) => step(value, event.key === "ArrowDown" ? 1 : -1, results.length));
            } else if ((event.key === "Home" && event.ctrlKey) || event.key === "PageUp") {
              event.preventDefault();
              setActive(0);
            } else if ((event.key === "End" && event.ctrlKey) || event.key === "PageDown") {
              event.preventDefault();
              setActive(results.length - 1);
            } else if (event.key === "Enter") {
              event.preventDefault();
              choose(current);
            }
            // The same shortcut that opened the palette closes it.
            else if (event.key.toLowerCase() === "k" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              onClose();
            }
          }}
        />
        <kbd className="palette-escape phone:hidden" aria-hidden="true">
          Esc
        </kbd>
      </div>
      <div
        id={listId}
        role="listbox"
        aria-label="Results"
        className="palette-list min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5"
      >
        {/* Keyed by starting command too: a name that ever repeats must not leave a stale group behind when filtering starts. */}
        {groups
          ? groups.map((group) => (
              <div
                key={`${group.name}:${group.items[0]?.id ?? group.startIndex}`}
                role="group"
                aria-label={group.name}
              >
                <div
                  className="palette-heading px-2.5 pt-2.5 pb-1 text-[0.6875rem] font-semibold tracking-[0.6px] text-muted-text uppercase"
                  aria-hidden="true"
                >
                  {group.name}
                </div>
                {group.items.map((command, offset) => option(command, group.startIndex + offset))}
              </div>
            ))
          : results.map((command, position) => option(command, position))}
      </div>
      <p className="sr-only" role="status">
        {searching
          ? (() => {
              const matches = results.filter((command) => !command.trailing).length;
              return `${matches || "No"} ${matches === 1 ? "match" : "matches"}`;
            })()
          : ""}
      </p>
      <footer
        className="palette-footer flex gap-4 border-t border-line px-4 py-2 text-[0.6875rem] text-muted-text phone:hidden [&_kbd]:mr-[3px]"
        aria-hidden="true"
      >
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> move
        </span>
        <span>
          <kbd>Enter</kbd> open
        </span>
        <span>
          <kbd>Esc</kbd> close
        </span>
      </footer>
    </Dialog>
  );
}

/** One result. Memoized, so typing a filter does not render the rows it leaves unchanged. */
export const PaletteOption = memo(function PaletteOption({
  command,
  id,
  label,
  active,
  searching,
  onHover,
  onChoose,
}: {
  command: Command;
  id: string;
  label: string;
  active: boolean;
  /** Filtered, each row names its group. */
  searching: boolean;
  onHover: (command: Command) => void;
  onChoose: (command: Command) => void;
}) {
  return (
    // oxlint-disable-next-line jsx-a11y/click-events-have-key-events -- Keyboard selection is handled on the combobox input via aria-activedescendant.
    <div
      id={id}
      role="option"
      aria-selected={active}
      tabIndex={-1}
      className={cn(
        "palette-option flex min-h-[44px] cursor-pointer items-center gap-3 rounded-[10px] px-2.5 py-1.5 phone:min-h-[52px] phone:[&_kbd]:hidden",
        active && "active bg-accent-soft",
      )}
      onPointerMove={() => {
        if (!active) onHover(command);
      }}
      onPointerDown={(event) => event.preventDefault()}
      onClick={() => onChoose(command)}
    >
      {command.icon}
      <span className="palette-copy grid min-w-0 flex-1 [&_small]:text-xs [&_small]:text-muted-text">
        <span className="palette-label truncate text-sm">{label}</span>
        {command.detail && <small>{command.detail}</small>}
      </span>
      {searching && !command.trailing && (
        <small className="palette-group shrink-0 text-[0.6875rem] text-muted-text">
          {command.group}
        </small>
      )}
      {command.checked && <Icon name="check" size={16} className="palette-check text-brand" />}
      {command.checked && <span className="sr-only">, current</span>}
      {command.hint && <kbd aria-hidden="true">{command.hint}</kbd>}
    </div>
  );
});
