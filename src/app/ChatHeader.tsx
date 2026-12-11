import { memo, useRef } from "react";
import type { ActivityState, Bootstrap, Bot } from "../shared/types";
import type { GroupRoom } from "../shared/collaboration";
import { memberNames } from "./home-rooms";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { MODEL_CHIP_CLASS, ModelChipFace, modelChipTitle } from "../components/ModelChip";
import { ChatModelPicker, Loading } from "./panels";
import type { View } from "./view";
const titles: Record<Exclude<View, "conversation" | "group">, [string, string]> = {
  find: ["Search & saved", "Past answers, saved items and automations"],
  today: ["Today", "Your assistants, at a glance"],
  outputs: ["Outputs", "Interactive views, drafts, cards and files across your assistants"],
};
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
  boot,
  selected,
  room,
  avatarState,
  offline = false,
  modelLocked = false,
  railOpen,
  onOpenRail,
  onDetails,
  onModelSaved,
}: {
  view: View;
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
  onDetails: (bot: Bot) => void;
  onModelSaved: () => void;
}) {
  // Simple presentation never shows a model.
  const model = boot.preferences.presentation === "advanced";
  const identityButton = useRef<HTMLButtonElement>(null);
  const identity = view === "conversation" && selected;
  return (
    <header
      className={`chat-header flex min-h-[90px] shrink-0 items-center gap-3.5 border-b border-line px-9 py-[18px] tablet:px-6 phone:min-h-[68px] phone:gap-2.5 phone:px-3 phone:pt-[max(12px,env(safe-area-inset-top))] phone:pb-3 phone:[&>.icon-button]:-mx-1 phone:[&>.icon-button]:h-[44px] phone:[&>.icon-button]:w-[44px] phone:[&_.avatar-wrap]:!h-[34px] phone:[&_.avatar-wrap]:!w-[34px] [&_.chat-title]:min-w-0 [&_.chat-title]:flex-1 [&_.chat-title_h1]:mb-1 [&_.chat-title_h1]:truncate [&_.chat-title_h1]:text-[1.1875rem] phone:[&_.chat-title_h1]:text-base [&_.chat-title_p]:m-0 [&_.chat-title_p]:truncate [&_.chat-title_p]:text-xs [&_.chat-title_p]:text-muted-text phone:[&_.chat-title_p]:text-[0.625rem]${identity ? " chat-header-identity phone:grid phone:grid-cols-[44px_minmax(0,1fr)_44px] phone:pt-[max(8px,env(safe-area-inset-top))] phone:pb-2 phone:[&_.avatar-wrap]:!h-10 phone:[&_.avatar-wrap]:!w-10" : view === "today" ? " chat-header-today px-[max(32px,calc((100%-720px)/2))] phone:px-3 [&_.chat-title_h1]:text-2xl [&_.chat-title_h1]:font-semibold [&_.chat-title_p]:text-[0.8125rem]" : ""}`}
    >
      <button
        className="mobile-only icon-button chat-back"
        aria-label="Back to assistants"
        aria-expanded={railOpen}
        aria-controls="assistant-navigation"
        onClick={onOpenRail}
      >
        <Icon name="back" />
      </button>
      {view === "group" ? (
        <div className="chat-title">
          <h1>{room?.name ?? "Group chat"}</h1>
          <p>{room ? memberNames(room) : "Two to six assistants in one conversation"}</p>
        </div>
      ) : view !== "conversation" ? (
        <div className="chat-title">
          <h1>{titles[view][0]}</h1>
          <p>{titles[view][1]}</p>
        </div>
      ) : selected ? (
        /* Avatar, name and model chip each own a grid cell, so no control's box covers another's. */
        <div
          className={`chat-identity-wrap grid min-w-0 flex-1 grid-cols-[42px_minmax(0,1fr)] items-center gap-x-3.5 gap-y-1 phone:col-start-2 phone:grid-cols-[minmax(0,1fr)] phone:justify-items-center phone:gap-y-[3px] ${model ? "with-model grid-rows-[auto_auto] phone:grid-rows-[auto_auto_auto]" : "grid-rows-[auto] phone:grid-rows-[auto_auto]"}`}
        >
          {/* A larger place to click for pointers; the name button is the one control for keyboards and screen readers. */}
          {/* It focuses the name button first, so closing details returns there, as from the name. */}
          <span
            className="chat-identity-avatar col-start-1 row-span-full flex cursor-pointer phone:col-start-1 phone:row-start-1 phone:row-end-2"
            aria-hidden="true"
            onClick={() => {
              identityButton.current?.focus({ preventScroll: true });
              onDetails(selected);
            }}
          >
            <Avatar
              avatar={selected.avatar}
              state={avatarState === "blocked" ? "idle" : avatarState}
              size={42}
              offline={offline}
              name={selected.name}
              botId={selected.id}
            />
          </span>
          <h1
            className={`chat-identity-heading col-start-2 m-0 min-w-0 [font-size:inherit] [font-weight:inherit] tracking-normal phone:col-start-1 phone:row-start-2 phone:row-end-3 phone:flex phone:max-w-full phone:justify-center ${model ? "row-start-1" : "row-span-full"}`}
          >
            <button
              ref={identityButton}
              className="chat-identity group/identity -my-0.5 -ml-2 flex max-w-full items-center rounded-2xl border-0 py-0.5 pr-3 pl-2 text-left text-ink phone:m-0 phone:rounded-[14px] phone:px-2.5 phone:pt-0.5 phone:pb-1 phone:text-center"
              aria-haspopup="dialog"
              title="Details, pin, artifacts and settings"
              onClick={() => onDetails(selected)}
            >
              <span className="chat-title grid gap-1">
                {/* The chevron follows the name, so it never floats between the name and a wider model chip. */}
                <span className="chat-name-line flex min-w-0 items-center gap-1">
                  <span className="chat-name truncate text-[1.1875rem] font-semibold tracking-[-0.4px] phone:max-w-full phone:text-xs phone:tracking-normal">
                    {selected.name}
                  </span>
                  <Icon
                    name="chevron"
                    size={16}
                    className="chat-identity-chevron flex-none text-muted-text transition-transform duration-140 group-hover/identity:translate-x-0.5 phone:hidden"
                  />
                </span>
                {!model && (
                  <span className="chat-summary truncate text-xs text-muted-text phone:hidden">
                    {botSummary(selected)}
                  </span>
                )}
              </span>
            </button>
          </h1>
          {model && (
            <div className="chat-model-slot col-start-2 row-start-2 -ml-2 max-w-full justify-self-start phone:col-start-1 phone:row-start-3 phone:ml-0 phone:justify-self-center">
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
