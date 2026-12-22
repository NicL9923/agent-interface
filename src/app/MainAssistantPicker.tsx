import { useId, useState } from "react";
import type { Bootstrap, Bot, Preferences } from "../shared/types";
import { mainCandidate, mainEligible, mainIneligibleReason } from "../shared/main-assistant";
import { Avatar } from "../components/Avatar";
import { Icon } from "../components/Icon";
import { Button } from "../components/ui/button";
import { Dialog } from "../components/ui/dialog";
import { FormMessage } from "../components/ui/form-message";
import { useMainChange } from "./main-change";

/**
 * Choosing a main assistant. Only your own personal assistants can be one, and topic channels are
 * left out. Each other assistant says why it can't, and a shared or ownerless one offers Make it
 * personal, which opens its settings.
 */
export function MainAssistantPicker({
  boot,
  applyPreferences,
  onCreate,
  selectedId,
  onMakePersonal,
  onClose,
}: {
  boot: Bootstrap;
  applyPreferences: (value: Preferences) => void;
  onCreate: () => void;
  selectedId?: string;
  onMakePersonal: (bot: Bot) => void;
  onClose: () => void;
}) {
  const titleId = useId();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const main = useMainChange(boot, applyPreferences);
  const currentId = boot.preferences.mainBotId;
  const rank = (bot: Bot) => (bot.id === currentId ? 2 : bot.id === selectedId ? 1 : 0);
  const eligible = boot.bots
    .filter(
      (bot) =>
        mainCandidate(bot, boot.user.id) ||
        (bot.id === currentId && mainEligible(bot, boot.user.id)),
    )
    .sort((a, b) => rank(b) - rank(a));
  const others = boot.bots.filter((bot) => !bot.topicChannel && !mainEligible(bot, boot.user.id));
  const selectable = selectedId !== currentId && eligible.some((bot) => bot.id === selectedId);
  const choose = (bot: Bot) => {
    setBusy(bot.id);
    setError("");
    void main
      .change(bot.id)
      .then(
        (result) => {
          if (result === "changed") onClose();
        },
        (cause: unknown) =>
          setError(cause instanceof Error ? cause.message : "That didn't save. Try again."),
      )
      .finally(() => setBusy(null));
  };
  const row = (bot: Bot, action: React.ReactNode, note?: string) => (
    <li
      key={bot.id}
      aria-current={bot.id === selectedId && mainEligible(bot, boot.user.id) ? "true" : undefined}
      className="main-picker-row flex flex-wrap items-center gap-3 aria-current:ring-2 aria-current:ring-brand [&_button]:max-w-full [&_button]:whitespace-normal [&_button]:[overflow-wrap:anywhere] phone:[&_button]:w-full rounded-[14px] bg-raised p-2.5 [&_small]:block [&_small]:leading-[1.4] [&_small]:text-muted-text"
    >
      <Avatar avatar={bot.avatar} size={40} name={bot.name} reducedMotion />
      <span className="row-text min-w-0 flex-[1_1_10rem] [overflow-wrap:anywhere]">
        <strong>{bot.name}</strong>
        <small>
          {note ??
            (bot.id === selectedId
              ? "Selected for setup"
              : (bot.description ?? "Your personal assistant"))}
        </small>
      </span>
      {action}
    </li>
  );
  return (
    <>
      <Dialog
        className="settings-sheet main-picker"
        aria-labelledby={titleId}
        initialFocus={selectable ? '[aria-current="true"] button' : `#${CSS.escape(titleId)}`}
        onCancel={onClose}
        onClose={onClose}
      >
        <header className="sheet-header">
          <h2 id={titleId} tabIndex={-1}>
            Choose a main assistant
          </h2>
          <Button className="sheet-close" aria-label="Close" onClick={onClose}>
            <Icon name="close" />
          </Button>
        </header>
        <div className="sheet-body">
          <p className="muted">
            Your main assistant helps coordinate work across chats. Only you can open its chat.
            Check-ins are optional and off by default.
          </p>
          <Button
            className="primary w-full whitespace-normal [overflow-wrap:anywhere]"
            disabled={!!busy}
            onClick={onCreate}
          >
            Create a personal assistant
          </Button>
          {eligible.length > 0 && (
            <ul
              className="main-picker-list mt-3 grid list-none gap-2 p-0"
              aria-label="Your personal assistants"
            >
              {eligible.map((bot) =>
                row(
                  bot,
                  bot.id === currentId ? (
                    <span className="inline-flex min-h-11 items-center gap-1.5 px-2 font-semibold text-brand">
                      <Icon name="check" />
                      Current
                    </span>
                  ) : (
                    <Button className="primary" disabled={!!busy} onClick={() => choose(bot)}>
                      {busy === bot.id ? "Saving…" : "Make main"}
                    </Button>
                  ),
                ),
              )}
            </ul>
          )}
          {others.length > 0 && (
            <details className="mt-4">
              <summary className="cursor-pointer py-3 font-semibold">
                Make a shared assistant personal
              </summary>
              <p>
                Others in your household will lose access to that assistant and its conversation.
                Review sharing in settings before confirming.
              </p>
              <ul
                className="main-picker-list mt-3 grid list-none gap-2 p-0"
                aria-label="Other assistants"
              >
                {others.map((bot) =>
                  row(
                    bot,
                    <Button
                      disabled={!!busy}
                      onClick={() => {
                        onClose();
                        onMakePersonal(bot);
                      }}
                    >
                      Make it personal
                    </Button>,
                    mainIneligibleReason(bot, boot.user.id),
                  ),
                )}
              </ul>
            </details>
          )}
          {error && (
            <FormMessage tone="error" className="settings-footnote">
              {error}
            </FormMessage>
          )}
        </div>
      </Dialog>
      {main.confirmation}
    </>
  );
}
