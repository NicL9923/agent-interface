import { memo, useMemo, type CSSProperties } from "react";
import { Button } from "../components/ui/button";
import type { ActivityState, Bootstrap, Bot, Preferences } from "../shared/types";
import type { GroupRoom } from "../shared/collaboration";
import { Avatar, stateLabels } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { useMinute } from "../components/When";
import { formatListDate } from "../time";
import type { View } from "./view";
import type { AppUpdate } from "./use-browser";
import { ProviderUpdateBanner } from "../components/ProviderUpdates";
import { UpdateNotice } from "./UpdateNotice";
import { BotMenu } from "./BotMenu";
import { prefetchFirstPage } from "./conversation-page";
import { NewMenu } from "./NewMenu";
import { memberNames, roomFaces, roomPreview, type PendingGroup } from "./home-rooms";
import { isUnread, type ReadThrough } from "./unread";
import { AccountMenu, initials } from "./AccountMenu";
import { mainBot, pinnedBots } from "../shared/main-assistant";
import { useHomeReasons, type HomeReason } from "./use-home-reasons";

const BOT_ITEM_BASE =
  "bot-item flex w-full items-center rounded-[14px] border-0 text-left hover:enabled:bg-[color-mix(in_srgb,var(--accent-soft)_55%,transparent)] [&.selected]:bg-accent-soft [&.selected:hover:enabled]:bg-accent-soft [&>span:nth-child(2)]:min-w-0 [&>span:nth-child(2)]:flex-1 [&_small]:mt-[5px] [&_small]:block [&_small]:truncate [&_small]:text-[0.6875rem] [&_small]:text-muted-text [&_small.bot-activity]:flex [&_small.bot-activity]:items-center [&_small.bot-activity]:gap-1.5 [&_small.bot-activity]:font-medium [&_small.bot-activity]:text-brand [&_small.bot-activity.state-blocked]:text-attention [&_small.bot-activity.state-failed]:text-danger [&_small.bot-activity.state-interrupted]:text-muted-text [&_small.bot-activity.state-waiting]:text-muted-text [&_strong]:block [&_strong]:truncate [&_strong]:text-sm [&_strong]:font-semibold";
const BOT_ROW_CLASS = `${BOT_ITEM_BASE} bot-row mb-0.5 min-h-16 gap-[13px] p-2.5 select-none [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none] phone:min-h-[78px] phone:gap-4 phone:px-1.5 phone:py-3 [&.selected]:phone:bg-transparent [&.selected:hover:enabled]:phone:bg-accent-soft [&.unread_small:not(.bot-activity)]:text-ink [&.unread_strong]:font-bold [&.unread_strong]:text-ink [&_small]:text-[0.8125rem] [&_small]:leading-[1.5] phone:[&_small]:mt-1 phone:[&_small]:text-sm [&_small:not(.bot-activity)]:line-clamp-2 [&_small:not(.bot-activity)]:whitespace-normal [&_strong]:block [&_strong]:text-[0.9375rem] [&_strong]:leading-[1.4] [&_strong]:whitespace-normal phone:[&_strong]:text-[1.0625rem]`;
const BOT_ROW_TOP_CLASS =
  "bot-row-top flex flex-wrap items-baseline gap-x-2 gap-y-1 [&_strong]:min-w-0 [&_strong]:flex-1 [&_time]:shrink-0 [&_time]:text-[0.6875rem] [&_time]:text-muted-text phone:[&_time]:text-xs";
const BOT_ROW_META_CLASS =
  "bot-row-meta inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap";
const BOT_SECTION_CLASS =
  "bot-section mb-5 [&_h2]:mt-3 [&_h2]:mb-2 [&_h2]:px-2.5 [&_h2]:text-xs [&_h2]:leading-[1.5] [&_h2]:font-semibold [&_h2]:tracking-[0.07em] [&_h2]:text-muted-text [&_h2]:uppercase";

/** Group chats on home: the rooms in order, what is open, and how to make or finish one. */
export type HomeGroups = {
  rooms: GroupRoom[];
  /** The room open in the main pane. */
  roomId: string;
  /** False when the server cannot host groups at all, which hides the choice to make one. */
  canCreate: boolean;
  /** Why making one is not possible right now, when it is not. */
  hint?: string | undefined;
  /** A saved creation whose outcome is unknown. */
  pending: PendingGroup | null;
  onSelect: (id: string) => void;
  onCreate: () => void;
};

/** Home without group chats. */
export const noGroups: HomeGroups = {
  rooms: [],
  roomId: "",
  canCreate: false,
  pending: null,
  onSelect: () => {},
  onCreate: () => {},
};

/**
 * Home: pinned assistants up top, then everyone else with their latest message.
 * Memoized so typing and streamed replies do not redraw every row and live avatar.
 */
export const Sidebar = memo(function Sidebar({
  boot,
  botId,
  shownBotId,
  openBotId,
  openReasonText,
  openReasonNeeds,
  readThrough,
  groups = noGroups,
  view,
  state,
  connectionLost,
  offline,
  mobile,
  open,
  update,
  onSelectBot,
  onView,
  onAutomations,
  automationsOpen = false,
  onNewBot,
  onSettings,
  onUsage,
  onSignOut,
  onPin,
  onBotSettings,
  onMoveToSection,
  onNewSection,
  onChooseMain,
  onDismissMainSuggestion,
  onBrainDump,
  voiceHost,
  onNewChannel,
}: {
  boot: Bootstrap;
  botId: string;
  /** The chat on screen now, which is never marked unread. */
  shownBotId?: string;
  /** The assistant whose chat is loaded or loading, and why it stopped if it did. */
  openBotId?: string;
  openReasonText?: string;
  openReasonNeeds?: boolean;
  readThrough: ReadThrough;
  /** Group chats listed beside the assistants. Without any, home shows assistants alone. */
  groups?: HomeGroups;
  view: View;
  state: ActivityState;
  connectionLost: boolean;
  offline: boolean;
  mobile: boolean;
  open: boolean;
  update: AppUpdate | null;
  onSelectBot: (id: string) => void;
  onView: (view: View) => void;
  onAutomations?: (tab: "automations") => void;
  /** The page on screen is Automations, which shares its view with Search. */
  automationsOpen?: boolean;
  onNewBot: () => void;
  onSettings: () => void;
  onUsage: () => void;
  onSignOut: () => void;
  onPin: (bot: Bot) => void;
  onBotSettings: (bot: Bot) => void;
  onMoveToSection: (bot: Bot, sectionId: string | null) => void;
  onNewSection: (bot: Bot) => void;
  /** Opens the main assistant picker. Without it, home never suggests choosing one. */
  onChooseMain?: () => void;
  onDismissMainSuggestion?: () => void;
  voiceHost?: (node: HTMLDivElement | null) => void;
  onBrainDump?: () => void;
  onNewChannel?: () => void;
}) {
  const prefs = boot.preferences;
  // The main assistant leads the pinned grid; its topic channels render flush in a Channels section.
  const main = mainBot(prefs, boot.bots);
  const channelRecords =
    main && Array.isArray(boot.channels)
      ? boot.channels.filter((ch) => ch.parentBotId === main.id && ch.botId !== main.id)
      : [];
  const channelById = new Map(channelRecords.map((ch) => [ch.botId, ch]));
  const seenChannels = new Set<string>();
  const channelBots: Bot[] = [];
  for (const ch of channelRecords) {
    if (seenChannels.has(ch.botId)) continue;
    const bot = boot.bots.find((item) => item.id === ch.botId);
    if (bot && bot !== main) {
      seenChannels.add(ch.botId);
      channelBots.push(bot);
    }
  }
  const roster = boot.bots.filter((bot) => !seenChannels.has(bot.id));
  const pinned = pinnedBots(prefs, roster);
  const pinnedIds = new Set(pinned.map((bot) => bot.id));
  const unpinned = roster.filter((bot) => !pinnedIds.has(bot.id));
  const suggestMain =
    !main && !prefs.mainSuggestionDismissed && !!onChooseMain && boot.bots.length > 0;
  const sections = prefs.sections
    .map((section) => ({
      ...section,
      bots: unpinned.filter((bot) => section.botIds.includes(bot.id)),
    }))
    .filter((section) => section.bots.length);
  const rest = unpinned.filter(
    (bot) => !prefs.sections.some((section) => section.botIds.includes(bot.id)),
  );
  const activity = (bot: Bot): ActivityState =>
    connectionLost ? "disconnected" : bot.id === botId ? state : bot.activity;
  // A phone's home shows no page, so nothing there is the current one. `data-here` still marks where
  // the person came from, for focus to return to.
  const covering = mobile && open;
  const current = (bot: Bot) => bot.id === botId && view === "conversation";
  const reasonFor = useHomeReasons(boot.bots, activity, {
    ...(openBotId !== undefined ? { botId: openBotId } : {}),
    ...(openReasonText !== undefined
      ? { reason: { text: openReasonText, needs: !!openReasonNeeds } }
      : {}),
  });
  const unread = (bot: Bot) => isUnread(bot, shownBotId, readThrough);
  // Rows compare what they show, so a refresh that rebuilds every bot re-renders only the ones that changed.
  const menuPrefs = useMemo(
    () => ({
      key: JSON.stringify([prefs.mainBotId, prefs.favorites, prefs.sections]),
      value: prefs,
    }),
    [prefs],
  );
  const handlers = useMemo<RowHandlers>(
    () => ({ onSelectBot, onPin, onBotSettings, onMoveToSection, onNewSection }),
    [onSelectBot, onPin, onBotSettings, onMoveToSection, onNewSection],
  );
  const rowProps = (bot: Bot) => {
    const botState = activity(bot);
    const reason = reasonFor(bot);
    return {
      bot,
      botKey: JSON.stringify(bot),
      preferences: menuPrefs.value,
      prefsKey: menuPrefs.key,
      selected: current(bot),
      unread: unread(bot),
      activity: botState,
      reason: reason?.text,
      needs: !!reason?.needs,
      covering,
      working: !connectionLost && botState !== "idle" && botState !== "done",
      mobile,
      offline,
      handlers,
    };
  };
  const row = (bot: Bot) => <BotRow key={bot.id} {...rowProps(bot)} />;

  // Group chats sit in the same list as the assistants outside any section, so the list is named for both.
  const chatsName = groups.rooms.length || groups.pending ? "chats" : "assistants";
  const roomRow = (room: GroupRoom) => {
    const faces = roomFaces(room, boot.bots);
    return (
      <RoomRow
        key={room.room_id}
        room={room}
        faces={faces}
        facesKey={JSON.stringify(faces.map(({ member, bot }) => [member, bot?.avatar, bot?.name]))}
        selected={view === "group" && groups.roomId === room.room_id}
        covering={covering}
        mobile={mobile}
        onSelect={groups.onSelect}
      />
    );
  };

  const finishRow = groups.pending && (
    <li key="finish-group">
      <Button
        className={`${BOT_ROW_CLASS} room-row room-pending [&_strong]:text-brand`}
        onClick={groups.onCreate}
      >
        <span
          className="home-row-avatar room-faces relative block shrink-0"
          aria-hidden="true"
          style={{ width: mobile ? 52 : 44, height: mobile ? 52 : 44 }}
        >
          <span className="room-face room-face-icon static grid h-full w-full place-items-center rounded-full bg-accent-soft text-xs font-[650] text-brand shadow-[0_0_0_2px_var(--rail,var(--surface))]">
            <Icon name="groups" size={20} />
          </span>
        </span>
        <span className="bot-row-text min-w-0 flex-1">
          <span className={BOT_ROW_TOP_CLASS}>
            <span className="bot-row-name flex min-w-0 flex-[1_1_10ch]">
              <strong>Finish creating group</strong>
            </span>
          </span>
          <small>
            {groups.pending.name} · {groups.pending.botIds.length} assistants. The saved request
            will be checked with WildBots.
          </small>
        </span>
      </Button>
    </li>
  );

  const chatRows = rest.length > 0 || groups.rooms.length > 0 || !!finishRow;
  const status = connectionLost ? (offline ? "offline" : "reconnecting") : "connected";
  return (
    <aside
      id="assistant-navigation"
      className={`bot-rail home flex min-h-0 w-[clamp(280px,28vw,336px)] shrink-0 flex-col border-r border-line bg-rail pt-[max(18px,env(safe-area-inset-top))] pr-4 pb-[max(12px,env(safe-area-inset-bottom))] pl-[max(16px,env(safe-area-inset-left))] motion-reduce:transition-none phone:fixed phone:inset-0 phone:z-10 phone:w-full phone:border-r-0 phone:bg-surface phone:pt-[max(12px,env(safe-area-inset-top))] phone:pr-[max(18px,env(safe-area-inset-right))] phone:pb-[max(12px,env(safe-area-inset-bottom))] phone:pl-[max(18px,env(safe-area-inset-left))] ${open ? "open phone:visible phone:translate-x-0 phone:[transition:transform_240ms_cubic-bezier(0.2,0.8,0.2,1)]" : "phone:invisible phone:-translate-x-full phone:[transition:transform_240ms_cubic-bezier(0.2,0.8,0.2,1),visibility_0s_linear_240ms]"}`}
      aria-label="Assistants"
      inert={mobile && !open}
    >
      <div ref={voiceHost} className="shrink-0 empty:hidden" />
      <header className="home-bar flex shrink-0 items-center gap-2.5 px-0.5 pt-0 pb-4 phone:pb-5">
        <AccountMenu
          user={boot.user}
          status={status}
          onUsage={onUsage}
          onSettings={onSettings}
          onSignOut={onSignOut}
        />
        {connectionLost && (
          <span className="home-sync flex min-w-0 items-center gap-[7px] text-sm text-muted-text">
            <Icon
              name={offline ? "offline" : "spinner"}
              size={16}
              className={offline ? undefined : "spin"}
            />
            {offline ? "Offline" : "Reconnecting"}
          </span>
        )}
        <span className="home-bar-actions ml-auto flex gap-2">
          <Button
            className="home-round relative grid h-[44px] w-[44px] shrink-0 place-items-center rounded-full border border-line bg-raised p-0 text-ink hover:enabled:bg-accent-soft aria-[current=page]:border-brand aria-[current=page]:bg-accent-soft"
            aria-label="Search & saved"
            {...here(view === "find" && !automationsOpen, covering)}
            onClick={() => onView("find")}
          >
            <Icon name="search" />
          </Button>
          <NewMenu
            canGroup={groups.canCreate}
            {...(groups.hint !== undefined ? { groupHint: groups.hint } : {})}
            onNewBot={onNewBot}
            onNewGroup={groups.onCreate}
            {...(main && onNewChannel ? { onNewChannel } : {})}
          />
        </span>
      </header>
      <UpdateNotice update={update} />
      <div className="home-scroll relative -mx-4 min-h-0 flex-1 overflow-auto overscroll-contain px-4 pt-0 pb-4 phone:-mx-[18px] phone:px-[18px] phone:pb-6">
        <div className="@container">
          <nav
            className="home-links grid grid-cols-2 gap-1 pt-0.5 pb-3.5 @max-[15rem]:grid-cols-1 @min-[30rem]:grid-cols-4 phone:pb-3 [&_button]:inline-flex [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5 @max-[18.5rem]:[&_.icon]:hidden [&_button]:rounded-full [&_button]:px-2 [&_button]:py-[7px] [&_button]:text-[0.8125rem] [&_button]:text-muted-text phone:[&_button]:min-h-11 coarse:[&_button]:min-h-11 phone:[&_button]:text-sm [&_button[aria-current='page']]:border-transparent [&_button[aria-current='page']]:bg-accent-soft [&_button[aria-current='page']]:text-ink [&_button[aria-current='page']_.icon]:text-brand"
            aria-label="Household"
          >
            <Button {...here(view === "today", covering)} onClick={() => onView("today")}>
              <Icon name="today" size={16} /> Today
            </Button>
            <Button {...here(view === "outputs", covering)} onClick={() => onView("outputs")}>
              <Icon name="file-text" size={16} /> Outputs
            </Button>
            <Button {...here(view === "lists", covering)} onClick={() => onView("lists")}>
              <Icon name="check" size={16} /> Lists
            </Button>
            {onAutomations && (
              <Button
                {...here(view === "find" && automationsOpen, covering)}
                onClick={() => onAutomations("automations")}
              >
                <Icon name="sliders" size={16} /> Automations
              </Button>
            )}
          </nav>
        </div>
        {boot.canManageHousehold && !offline && (!mobile || open) && <ProviderUpdateBanner />}
        {suggestMain && (
          <section
            className="home-main-suggestion mt-1.5 mb-3.5 grid gap-2.5 rounded-2xl border border-dashed border-[color-mix(in_srgb,var(--accent)_40%,transparent)] bg-[color-mix(in_srgb,var(--accent-soft)_35%,transparent)] p-3.5 [&_p]:m-0 [&_p]:text-sm [&_p]:leading-[1.5] [&_p]:text-ink"
            aria-label="Main assistant"
          >
            <p>
              <strong>Choose a main assistant:</strong> it checks in on what's coming up and hands
              work to your other assistants.
            </p>
            <span className="home-main-suggestion-actions flex flex-wrap gap-2">
              <Button className="primary" onClick={onChooseMain}>
                Choose
              </Button>
              <Button onClick={onDismissMainSuggestion}>Not now</Button>
            </span>
          </section>
        )}
        {pinned.length > 0 && (
          <ul
            className="home-pinned m-0 flex list-none flex-wrap justify-center gap-x-2 gap-y-1 px-0 pt-0 pb-3 [&>li]:flex [&>li]:max-w-[min(6.5rem,46%)] [&>li]:min-w-0 [&>li]:flex-[1_1_min(5rem,42%)]"
            aria-label="Pinned assistants"
          >
            {pinned.map((bot) => (
              <PinnedRow key={bot.id} {...rowProps(bot)} isMain={bot.id === main?.id} />
            ))}
          </ul>
        )}
        {main && (onBrainDump || onNewChannel) && (
          <div
            className="home-main-actions flex flex-wrap gap-2 px-1 pt-0 pb-3.5 phone:pb-3"
            role="group"
            aria-label="Main assistant actions"
          >
            {onBrainDump && (
              <Button
                className="home-main-chip inline-flex min-h-[30px] items-center gap-[5px] rounded-full px-2.5 py-[5px] text-xs coarse:min-h-[44px] phone:min-h-[44px] phone:px-3.5 phone:text-sm"
                onClick={onBrainDump}
              >
                <Icon name="sparkle" size={14} /> Brain dump
              </Button>
            )}
            {onNewChannel && (
              <Button
                className="home-main-chip inline-flex min-h-[30px] items-center gap-[5px] rounded-full px-2.5 py-[5px] text-xs coarse:min-h-[44px] phone:min-h-[44px] phone:px-3.5 phone:text-sm"
                onClick={onNewChannel}
              >
                <Icon name="plus" size={14} /> Channel
              </Button>
            )}
          </div>
        )}
        {main && channelBots.length > 0 && (
          <section className={BOT_SECTION_CLASS} aria-label={`${main.name} channels`}>
            <h2>Channels</h2>
            <ul className="home-channels m-0 grid list-none gap-0.5 p-0">
              {channelBots.map((channelBot) => {
                const topic = channelById.get(channelBot.id)?.topic;
                return (
                  <ChannelRow
                    key={channelBot.id}
                    {...rowProps(channelBot)}
                    {...(topic !== undefined ? { topic } : {})}
                  />
                );
              })}
            </ul>
          </section>
        )}
        {sections.map((section) => (
          <section className={BOT_SECTION_CLASS} key={section.id} aria-label={section.name}>
            <h2>{section.name}</h2>
            <ul className="home-list m-0 list-none p-0">{section.bots.map(row)}</ul>
          </section>
        ))}
        {chatRows && (
          <section
            className={BOT_SECTION_CLASS}
            aria-label={
              sections.length || pinned.length ? `More ${chatsName}` : `Your ${chatsName}`
            }
          >
            {sections.length > 0 && <h2>More {chatsName}</h2>}
            <ul className="home-list m-0 list-none p-0">
              {finishRow}
              {rest.map(row)}
              {groups.rooms.map(roomRow)}
            </ul>
          </section>
        )}
        {!boot.bots.length && (
          <div className="home-empty grid justify-items-center gap-1 px-2.5 py-7 text-center [&_h2]:m-0 [&_h2]:text-xl [&_p]:mt-2 [&_p]:mb-4 [&_p]:text-sm [&_p]:leading-[1.5]">
            <h2>No assistants yet</h2>
            <p className="muted">
              Create one to help your household plan, remember and get things done.
            </p>
            <Button className="primary" onClick={onNewBot}>
              Create an assistant
            </Button>
          </div>
        )}
      </div>
    </aside>
  );
});

type RowHandlers = {
  onSelectBot: (id: string) => void;
  onPin: (bot: Bot) => void;
  onBotSettings: (bot: Bot) => void;
  onMoveToSection: (bot: Bot, sectionId: string | null) => void;
  onNewSection: (bot: Bot) => void;
};

/**
 * What a row shows, as scalars and stable handlers. `bot` and `preferences` come rebuilt with every
 * bootstrap, so rows compare `botKey` and `prefsKey`, their content, instead of their identity.
 */
type RowProps = {
  bot: Bot;
  botKey: string;
  preferences: Preferences;
  prefsKey: string;
  selected: boolean;
  unread: boolean;
  activity: ActivityState;
  /** Why it needs this person or failed, when known. */
  reason?: HomeReason["text"] | undefined;
  needs: boolean;
  /** A phone's home, where no page is showing. */
  covering: boolean;
  working: boolean;
  mobile: boolean;
  offline: boolean;
  handlers: RowHandlers;
};

/**
 * Marks the page on screen. A phone's home shows none, so nothing there is the current page;
 * `data-here` still marks where the person came from, for focus to return to.
 */
const here = (on: boolean, covering: boolean) => ({
  "aria-current": on && !covering ? ("page" as const) : undefined,
  "data-here": on || undefined,
});

/** The state in words, followed by why when the assistant stopped for this person. */
function StateLine({ activity, reason, needs }: Pick<RowProps, "activity" | "reason" | "needs">) {
  const shown = needs ? "blocked" : activity;
  return (
    <small className={`bot-activity state-${shown}`}>
      <span className="line-clamp-2 min-w-0 whitespace-normal [overflow-wrap:anywhere]">
        {reason ? `${stateLabels[shown]}: ${reason}` : stateLabels[shown]}
      </span>
    </small>
  );
}

/** Props equal but for the ones whose content a key prop already stands for. */
function sameExcept<P extends object>(...covered: (keyof P)[]) {
  return (left: Readonly<P>, right: Readonly<P>) => {
    const keys = Object.keys(right) as (keyof P)[];
    return (
      keys.length === Object.keys(left).length &&
      keys.every((key) => covered.includes(key) || Object.is(left[key], right[key]))
    );
  };
}
const sameRow = sameExcept<RowProps>("bot", "preferences");

// Pointing at, pressing or focusing a row reads its chat before the click opens it.
function intent(botId: string, selected: boolean) {
  const prefetch = () => {
    if (!selected) prefetchFirstPage(botId);
  };
  return { onPointerEnter: prefetch, onPointerDown: prefetch, onFocus: prefetch };
}

function RowMenu({
  bot,
  preferences,
  handlers,
  children,
}: Pick<RowProps, "bot" | "preferences" | "handlers"> & { children: React.ReactElement }) {
  return (
    <BotMenu
      bot={bot}
      preferences={preferences}
      onPin={() => handlers.onPin(bot)}
      onSettings={() => handlers.onBotSettings(bot)}
      onMove={(sectionId) => handlers.onMoveToSection(bot, sectionId)}
      onNewSection={() => handlers.onNewSection(bot)}
    >
      {children}
    </BotMenu>
  );
}

const avatarState = (activity: ActivityState) =>
  activity === "done" || activity === "blocked" ? "idle" : activity;

const BotRow = memo(function BotRow(props: RowProps) {
  const { bot, selected, unread, activity, working, mobile, handlers, covering } = props;
  const { reason, needs } = props;
  return (
    <li>
      <RowMenu {...props}>
        <Button
          className={`${BOT_ROW_CLASS}${selected ? " selected" : ""}${unread ? " unread" : ""}`}
          {...here(selected, covering)}
          {...intent(bot.id, selected)}
          onClick={() => handlers.onSelectBot(bot.id)}
        >
          <span className="home-row-avatar flex shrink-0" aria-hidden="true">
            <Avatar
              avatar={bot.avatar}
              state={avatarState(activity)}
              size={mobile ? 52 : 44}
              name={bot.name}
              reducedMotion
            />
          </span>
          <span className="bot-row-text min-w-0 flex-1">
            <span className={BOT_ROW_TOP_CLASS}>
              <span className="bot-row-name flex min-w-0 flex-[1_1_10ch]">
                <strong>{bot.name}</strong>
              </span>
              {(unread || bot.lastMessage?.at) && (
                <span className={BOT_ROW_META_CLASS}>
                  {unread && <UnreadMark />}
                  {bot.lastMessage?.at && <ListDate value={bot.lastMessage.at} />}
                </span>
              )}
            </span>
            {working ? (
              <StateLine activity={activity} reason={reason} needs={needs} />
            ) : (
              <small>
                {bot.lastMessage?.text || (bot.shared ? "Shared assistant" : "Personal assistant")}
              </small>
            )}
          </span>
        </Button>
      </RowMenu>
    </li>
  );
}, sameRow);

const ChannelRow = memo(
  function ChannelRow(props: RowProps & { topic?: string }) {
    const { bot, topic, selected, unread, activity, working, offline, handlers, covering } = props;
    const { reason, needs } = props;
    return (
      <li>
        <Button
          className={`${BOT_ITEM_BASE} channel-row min-h-10 gap-[13px] px-2 py-1.5${selected ? " selected" : ""}${unread ? " unread" : ""}`}
          {...here(selected, covering)}
          {...intent(bot.id, selected)}
          onClick={() => handlers.onSelectBot(bot.id)}
        >
          <span
            className="channel-hash inline-grid h-6 w-6 shrink-0 place-items-center rounded-lg bg-accent-soft text-sm font-bold text-brand"
            aria-hidden="true"
          >
            #
          </span>
          <span className="bot-row-text min-w-0 flex-1">
            <span className={BOT_ROW_TOP_CLASS}>
              <strong>{topic || bot.name.replace(/^#/, "")}</strong>
              {(unread || bot.lastMessage?.at) && (
                <span className={BOT_ROW_META_CLASS}>
                  {unread && <UnreadMark />}
                  {bot.lastMessage?.at && <ListDate value={bot.lastMessage.at} />}
                </span>
              )}
            </span>
            {working &&
              (offline ? (
                <small className={`bot-activity state-${activity}`}>Offline</small>
              ) : (
                <StateLine activity={activity} reason={reason} needs={needs} />
              ))}
          </span>
        </Button>
      </li>
    );
  },
  sameExcept<RowProps & { topic?: string }>("bot", "preferences"),
);

type PinnedRowProps = RowProps & { isMain: boolean };
const samePinnedRow = sameExcept<PinnedRowProps>("bot", "preferences");

const PinnedRow = memo(function PinnedRow(props: PinnedRowProps) {
  const { bot, isMain, selected, unread, activity, mobile, offline, handlers, covering } = props;
  const { reason, needs } = props;
  const showActivity = activity !== "idle" && activity !== "done" && activity !== "disconnected";
  const shown = needs ? "blocked" : activity;
  return (
    <li>
      <RowMenu {...props}>
        <Button
          className={`${BOT_ITEM_BASE} pinned-bot flex w-full flex-col items-center gap-2 rounded-2xl border-0 px-1 py-2 [&_small.pinned-activity]:text-center [&_small.pinned-activity]:whitespace-normal select-none [-webkit-tap-highlight-color:transparent] [-webkit-touch-callout:none] hover:enabled:bg-[color-mix(in_srgb,var(--accent-soft)_55%,transparent)] phone:gap-2.5 ${selected ? "selected bg-accent-soft phone:bg-transparent" : "bg-transparent"}${unread ? " unread [&_.pinned-name]:font-bold [&_.pinned-name]:text-ink" : ""}`}
          {...here(selected, covering)}
          {...intent(bot.id, selected)}
          onClick={() => handlers.onSelectBot(bot.id)}
        >
          <span className="pinned-avatar relative inline-flex" aria-hidden="true">
            <Avatar
              avatar={bot.avatar}
              state={avatarState(activity)}
              size={mobile ? 68 : 52}
              name={bot.name}
              botId={bot.id}
              offline={offline}
            />
          </span>
          <span className="pinned-copy flex w-full flex-1 flex-col items-center gap-1 text-center">
            <span className="pinned-name block max-w-full overflow-hidden text-[0.8125rem] leading-[1.3] font-semibold whitespace-normal text-ink [overflow-wrap:anywhere] phone:text-[0.9375rem] [&_.unread-mark]:mr-[5px] [&_.unread-mark]:inline-block [&_.unread-mark]:align-[1px]">
              {unread && <UnreadMark />}
              {bot.name}
            </span>
            {isMain && (
              <>
                <span
                  className={`main-chip inline-flex shrink-0 items-center justify-center rounded-full px-1.5 py-0.5 text-[0.6875rem] leading-none font-[650] tracking-[0.04em] whitespace-nowrap uppercase ${selected ? "bg-brand text-surface" : "bg-accent-soft text-brand"}`}
                  aria-hidden="true"
                >
                  MAIN
                </span>
                <span className="sr-only">, main assistant</span>
              </>
            )}
            <small
              className={`pinned-activity mt-0 min-h-[1.3em] justify-center leading-[1.3] whitespace-normal [overflow-wrap:anywhere] phone:text-[0.8125rem] ${showActivity ? `bot-activity state-${shown}` : ""}${activity === "disconnected" ? " text-muted-text" : ""}`}
            >
              {showActivity ? stateLabels[shown] : null}
            </small>
            {reason && (
              <span className="pinned-reason line-clamp-2 max-w-full text-[0.6875rem] leading-[1.35] text-muted-text [overflow-wrap:anywhere] phone:text-xs">
                {reason}
              </span>
            )}
          </span>
        </Button>
      </RowMenu>
    </li>
  );
}, samePinnedRow);

type RoomRowProps = {
  room: GroupRoom;
  faces: ReturnType<typeof roomFaces>;
  /** The faces' content, since `faces` is rebuilt with every bootstrap. */
  facesKey: string;
  selected: boolean;
  mobile: boolean;
  /** A phone's home, where no page is showing. */
  covering: boolean;
  onSelect: (id: string) => void;
};

const RoomRow = memo(function RoomRow({
  room,
  faces,
  selected,
  mobile,
  covering,
  onSelect,
}: RoomRowProps) {
  return (
    <li>
      <Button
        className={`${BOT_ROW_CLASS} room-row${selected ? " selected" : ""}`}
        {...here(selected, covering)}
        onClick={() => onSelect(room.room_id)}
      >
        <RoomFaces faces={faces} cluster={mobile ? 52 : 44} />
        <span className="bot-row-text min-w-0 flex-1">
          <span className={BOT_ROW_TOP_CLASS}>
            <span className="bot-row-name flex min-w-0 flex-[1_1_10ch]">
              <strong>{room.name}</strong>
            </span>
            {room.latest?.at && (
              <span className={BOT_ROW_META_CLASS}>
                <ListDate value={room.latest.at} />
              </span>
            )}
          </span>
          <small>
            <span className="sr-only">Group chat with {memberNames(room)}. </span>
            {roomPreview(room)}
          </small>
        </span>
      </Button>
    </li>
  );
}, sameExcept<RoomRowProps>("faces"));

/** A dot for sight and a word for screen readers, which read it with the row's name. */
function UnreadMark() {
  return (
    <span className="unread-mark h-[9px] w-[9px] shrink-0 self-center rounded-full bg-brand">
      <span className="sr-only">Unread</span>
    </span>
  );
}

// Owns the minute clock, so only the dates re-render as time passes.
function ListDate({ value }: { value: string }) {
  useMinute();
  return <time dateTime={value}>{formatListDate(value)}</time>;
}

/**
 * A group's members as overlapping faces in the space one assistant's avatar takes, so rows line up.
 * Two faces sit on a diagonal, three in a triangle; a member this person cannot see shows an initial.
 */
function RoomFaces({ faces, cluster }: { faces: ReturnType<typeof roomFaces>; cluster: number }) {
  const size = Math.round(cluster * (faces.length === 2 ? 0.68 : 0.56));
  const layoutClass =
    faces.length === 2
      ? "[&_.room-face:nth-child(1)]:top-0 [&_.room-face:nth-child(1)]:left-0 [&_.room-face:nth-child(2)]:right-0 [&_.room-face:nth-child(2)]:bottom-0"
      : faces.length === 3
        ? "[&_.room-face:nth-child(1)]:top-0 [&_.room-face:nth-child(1)]:left-1/2 [&_.room-face:nth-child(1)]:-translate-x-1/2 [&_.room-face:nth-child(2)]:bottom-0 [&_.room-face:nth-child(2)]:left-0 [&_.room-face:nth-child(3)]:right-0 [&_.room-face:nth-child(3)]:bottom-0"
        : "";
  return (
    <span
      className={`home-row-avatar room-faces faces-${faces.length} relative block shrink-0 ${layoutClass}`}
      aria-hidden="true"
      style={{ width: cluster, height: cluster, "--face": `${size}px` } as CSSProperties}
    >
      {faces.map(({ member, bot }) => (
        <span
          className="room-face absolute grid h-[var(--face,100%)] w-[var(--face,100%)] place-items-center rounded-full bg-surface shadow-[0_0_0_2px_var(--rail,var(--surface))]"
          key={member.member_id}
        >
          {bot ? (
            <Avatar avatar={bot.avatar} size={size} name={bot.name} reducedMotion />
          ) : (
            <span className="room-face-initial grid h-full w-full place-items-center rounded-full bg-accent-soft text-xs font-[650] text-brand">
              {initials(member.display_name || member.profile)}
            </span>
          )}
        </span>
      ))}
    </span>
  );
}
