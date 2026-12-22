import { memo, useRef } from "react";
import type { ActivityState, Bootstrap, Bot } from "../shared/types";
import { groupAudience, type GroupRoom } from "../shared/collaboration";
import { memberNames } from "./home-rooms";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { MODEL_CHIP_CLASS, ModelChipFace, modelChipTitle } from "../components/ModelChip";
import { ChatModelPicker, Loading } from "./panels";
import type { View } from "./view";
const titles: Record<Exclude<View, "conversation" | "group">, [string, string]> = {
  find: ["Search & saved", "Past answers, saved items and automations"],
  today: ["Today", "Your assistants, at a glance"],
  lists: ["Lists", "Shared with your household"],
  outputs: ["Outputs", "Interactive views, drafts, cards and files across your assistants"],
};
/** Automations shares the Search view but is a page of its own. */
const automationsTitle: [string, string] = ["Automations", "Scheduled work your assistants run"];
/** Who the assistant belongs to. The model is shown only in Advanced, as its own chip. */
export function botSummary(bot: Bot) {
  return bot.shared
    ? "Shared with your household"
    : bot.ownerId
      ? "Your personal assistant"
      : "Personal, visible to the household";
}
// Stands in for the picker while it loads, or when it cannot load.
function ModelChipPlaceholder({ bot, failed = false }: { bot: Bot; failed?: boolean }) {
  const description = failed
    ? "Model controls unavailable. Reload to try again."
    : "Loading model controls";
  return (
    <div className="chat-model min-w-0" role={failed ? "status" : undefined}>
      <button
        type="button"
        className={MODEL_CHIP_CLASS}
        disabled
        aria-label={description}
        title={failed ? description : modelChipTitle(bot)}
      >
        <ModelChipFace bot={bot} />
      </button>
    </div>
  );
}
/**
 * Like a messaging app: a lone back button on phones, and the assistant itself as the
 * one control that opens its details, where pinning, artifacts and settings live.
 */
export const ChatHeader = memo(function ChatHeader({
  view,
  automationsOpen = false,
  boot,
  selected,
  room,
  avatarState,
  offline = false,
  modelLocked = false,
  railOpen,
  onOpenRail,
  backLabel,
  onDetails,
  onModelSaved,
}: {
  view: View;
  /** The Search view is showing Automations. */
  automationsOpen?: boolean;
  boot: Bootstrap;
  selected?: Bot;
  /** The open group chat, when the view is a group. It may not be listed yet. */
  room?: GroupRoom;
  avatarState: ActivityState;
  offline?: boolean;
  /** The model cannot change now: the server is out of reach, or a message is on its way. */
  modelLocked?: boolean;
  railOpen: boolean;
  onOpenRail: () => void;
  backLabel?: string;
  onDetails: (bot: Bot) => void;
  onModelSaved: () => void;
}) {
  // Simple presentation never shows a model.
  const model = boot.preferences.presentation === "advanced";
  const identityButton = useRef<HTMLButtonElement>(null);
  const identity = view === "conversation" && selected;
  const audience =
    room &&
    groupAudience(
      room.members.map((member) => member.profile),
      (id) => boot.bots.find((bot) => bot.id === id),
    );
  return (
    <header
      className={`chat-header flex min-h-[90px] shrink-0 items-center gap-3.5 border-b border-line px-9 py-[18px] tablet:px-6 phone:min-h-[68px] phone:gap-[10px] phone:px-[12px] phone:pt-[max(12px,env(safe-area-inset-top))] phone:pb-3 phone:[&>.icon-button]:-mx-1 phone:[&>.icon-button]:h-[44px] phone:[&>.icon-button]:w-[44px] phone:[&_.avatar-wrap]:!h-[34px] phone:[&_.avatar-wrap]:!w-[34px] [&_.chat-title]:min-w-0 [&_.chat-title]:flex-1 [&_.chat-title_h1]:mb-1 [&_.chat-title_h1]:truncate [&_.chat-title_h1]:text-[1.1875rem] phone:[&_.chat-title_h1]:text-base [&_.chat-title_p]:m-0 [&_.chat-title_p]:truncate [&_.chat-title_p]:text-xs [&_.chat-title_p]:text-muted-text phone:[&_.chat-title_p]:text-[0.625rem]${identity ? " chat-header-identity phone:grid phone:grid-cols-[44px_minmax(0,1fr)] phone:gap-[8px] phone:px-[12px] phone:pt-[max(8px,env(safe-area-inset-top))] phone:pb-2 phone:[&_.avatar-wrap]:!h-[40px] phone:[&_.avatar-wrap]:!w-[40px]" : view === "today" ? " chat-header-today px-[max(32px,calc((100%-720px)/2))] phone:px-3 [&_.chat-title_h1]:text-2xl [&_.chat-title_h1]:font-semibold [&_.chat-title_p]:text-[0.8125rem]" : ""}`}
    >
      <button
        className={
          backLabel
            ? "chat-back flex min-h-11 items-center gap-1 text-sm phone:w-[44px] phone:justify-center phone:border-0 phone:p-0"
            : "mobile-only icon-button chat-back"
        }
        aria-label={backLabel ?? "Back to assistants"}
        aria-expanded={backLabel ? undefined : railOpen}
        aria-controls={backLabel ? undefined : "assistant-navigation"}
        onClick={onOpenRail}
      >
        <Icon name="back" />
        {backLabel && <span className="phone:sr-only">{backLabel}</span>}
      </button>
      {view === "group" ? (
        <div className="chat-title">
          <h1>{room?.name ?? "Group chat"}</h1>
          <p>
            {room
              ? `${audience === "private" ? "Only you" : audience === "household" ? "Household" : "Check group access"} · ${memberNames(room)}`
              : "Two to six assistants in one conversation"}
          </p>
        </div>
      ) : view !== "conversation" ? (
        <div className="chat-title">
          <h1
            className={view === "find" ? "whitespace-normal! [overflow-wrap:anywhere]" : undefined}
          >
            {(automationsOpen && view === "find" ? automationsTitle : titles[view])[0]}
          </h1>
          <p>{(automationsOpen && view === "find" ? automationsTitle : titles[view])[1]}</p>
        </div>
      ) : selected ? (
        <div className="chat-identity-wrap flex min-w-0 flex-1 items-center gap-3 phone:col-start-2 phone:gap-[4px]">
          <h1 className="chat-identity-heading m-0 min-w-0 [font-size:inherit] [font-weight:inherit] tracking-normal phone:flex-1">
            <button
              ref={identityButton}
              className="chat-identity group/identity flex min-h-11 max-w-full items-center gap-3 rounded-2xl border-0 px-1 text-left text-ink phone:w-full phone:gap-[8px] phone:px-[4px]"
              aria-haspopup="dialog"
              title={botSummary(selected) + ". Details, pin, outputs and settings"}
              onClick={() => {
                identityButton.current?.focus({ preventScroll: true });
                onDetails(selected);
              }}
            >
              <span className="chat-identity-avatar flex shrink-0" aria-hidden="true">
                <Avatar
                  avatar={selected.avatar}
                  state={avatarState === "blocked" ? "idle" : avatarState}
                  size={42}
                  offline={offline}
                  name={selected.name}
                  botId={selected.id}
                />
              </span>
              <span className="chat-title grid min-w-0 grid-cols-[minmax(0,1fr)] gap-0.5">
                <span className="chat-name-line flex min-w-0 items-center gap-1">
                  <span className="chat-name truncate text-[1.1875rem] font-semibold tracking-[-0.4px] phone:text-base phone:tracking-normal">
                    {selected.name}
                  </span>
                  <Icon
                    name="chevron"
                    size={16}
                    className="chat-identity-chevron flex-none text-muted-text transition-transform duration-140 group-hover/identity:translate-x-0.5"
                  />
                </span>
                <span className="chat-audience text-xs text-muted-text">
                  {selected.shared || !selected.ownerId ? "Household" : "Only you"}
                </span>
              </span>
            </button>
          </h1>
          {model && (
            <div className="chat-model-slot ml-auto min-w-0 max-w-[42%] phone:shrink-0 phone:[&_.model-chip]:size-[44px] phone:[&_.model-chip]:justify-center phone:[&_.model-chip]:p-0 phone:[&_.model-chip]:after:hidden phone:[&_.model-chip-caret]:hidden phone:[&_.model-chip-name]:sr-only">
              <Loading
                loadingFallback={<ModelChipPlaceholder bot={selected} />}
                errorFallback={<ModelChipPlaceholder bot={selected} failed />}
              >
                <ChatModelPicker
                  bot={selected}
                  bootstrap={boot}
                  disabled={modelLocked}
                  onSaved={onModelSaved}
                />
              </Loading>
            </div>
          )}
        </div>
      ) : (
        <div className="chat-title">
          <h1>Welcome home</h1>
          <p>Your assistants will appear here once connected.</p>
        </div>
      )}
    </header>
  );
});
