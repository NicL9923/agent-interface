import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { groupCreateKey } from "../app/storage";
import { pendingGroup, type PendingGroup } from "../app/home-rooms";
import { stayAlso, useCloseRequest, type SheetClose } from "../app/close-request";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import type { Bootstrap } from "../shared/types";
import { GROUP_LIMITS, isReservedGroupHandle, type GroupRoom } from "../shared/collaboration";
import { Avatar } from "./Avatar";
import { Button } from "./ui/button";
import { Icon } from "./Icon";

/**
 * Starts a group chat from home's New menu. The request is saved before it is sent and kept
 * until the server answers, so a retry after a lost connection checks the same room instead of
 * making a second one. Home offers a saved request as "Finish creating group".
 * A name or choice not yet sent is unsaved work: Escape, the close button and the app's own close (the
 * browser's Back) ask before discarding it, as an edited sheet does. Cancel says so itself and does not ask.
 */
class GroupStorageError extends Error {}

export function GroupCreate({
  bootstrap,
  canSend,
  closer,
  onClose,
  onCreated,
}: {
  bootstrap: Bootstrap;
  canSend: boolean;
  closer?: RefObject<SheetClose | null>;
  onClose: () => void;
  onCreated: (room: GroupRoom) => void;
}) {
  const createKey = groupCreateKey(bootstrap.user.id);
  const action = useAction();
  const { busy, error } = action;
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [saved, setSaved] = useState<PendingGroup | null>(() => pendingGroup(bootstrap.user.id));
  const pendingAttempt = useRef<{ signature: string; input: PendingGroup } | null>(null);
  const titleId = useId();
  const writable = canSend && bootstrap.connection.connected;
  // A saved request is already kept, so only a form being filled in holds something to lose.
  const unsaved = !saved && (name.trim() !== "" || members.length > 0);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const showingConfirmDiscard = confirmDiscard && unsaved;
  const keepEditing = useRef<HTMLButtonElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const requestClose = () => (unsaved ? setConfirmDiscard(true) : onClose());
  // Whatever asked for the close, such as Back, does not go ahead if the person keeps editing.
  const stay = useRef<(() => void) | null>(null);
  useCloseRequest(closer, (onStay) => {
    if (!unsaved) return onClose();
    stay.current = stayAlso(stay.current, onStay);
    setConfirmDiscard(true);
  });
  useEffect(() => {
    if (showingConfirmDiscard) {
      keepEditing.current?.focus();
      return;
    }
    const kept = stay.current;
    stay.current = null;
    kept?.();
  }, [showingConfirmDiscard]);
  const create = () => {
    const trimmed = name.trim();
    const signature = JSON.stringify([trimmed, [...members].sort()]);
    let input: PendingGroup;
    if (saved) {
      input = saved;
    } else if (pendingAttempt.current?.signature === signature) {
      input = pendingAttempt.current.input;
    } else {
      input = { requestId: crypto.randomUUID(), name: trimmed, botIds: members };
      pendingAttempt.current = { signature, input };
    }
    let persisted = !!saved;
    return action.run(
      async () => {
        if (!persisted) {
          try {
            localStorage.setItem(createKey, JSON.stringify(input));
            persisted = true;
            setSaved(input);
          } catch {
            throw new GroupStorageError(
              "Couldn't save this request in your browser, so nothing was sent. Your group details are still here; free browser storage and try again.",
            );
          }
        }
        const value = await request("POST /groups", { body: input });
        try {
          localStorage.removeItem(createKey);
        } catch {
          /* Ignore cleanup failures after the server confirmed creation. */
        }
        pendingAttempt.current = null;
        setSaved(null);
        onCreated(value.room);
      },
      {
        onError: (cause) =>
          cause instanceof GroupStorageError
            ? cause.message
            : `${(cause as Error).message} Retry the saved request to check this room's creation.`,
      },
    );
  };
  const choices = bootstrap.bots.filter((bot) => !isReservedGroupHandle(bot.id));
  return (
    <Dialog
      ref={dialog}
      className="settings-sheet group-create-sheet"
      aria-labelledby={titleId}
      initialFocus="input, button.primary"
      onCancel={(event) => {
        if (!unsaved) return onClose();
        event.preventDefault();
        setConfirmDiscard(true);
      }}
      onClose={() => {
        // Closing and reopening in one pass, as Strict Mode does, queues an event for a dialog that is open.
        if (dialog.current?.open) return;
        if (!unsaved) return onClose();
        // A second Escape can close the dialog without a cancelable event, so put it back.
        dialog.current?.showModal();
        setConfirmDiscard(true);
      }}
    >
      <header className="sheet-header">
        <Button className="sheet-close" aria-label="Close" onClick={requestClose}>
          <Icon name="close" />
        </Button>
        <h2 id={titleId}>{saved ? "Finish creating group" : "New group chat"}</h2>
      </header>
      <form
        className="sheet-body group-create flex flex-col gap-3.5 pt-1 [&_.actions]:mb-0 [&_.actions]:justify-end [&_.actions_button]:min-h-[44px] [&_fieldset]:m-0 [&_fieldset_label]:mb-2.5 [&_fieldset_label]:flex [&_fieldset_label]:flex-row [&_fieldset_label]:items-center [&_fieldset_label]:gap-2.5 [&_fieldset_label:has(input:disabled)]:opacity-55"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        {error && <FormMessage tone="error">{error}</FormMessage>}
        {showingConfirmDiscard && (
          <div className="capability-note" role="alert">
            <p>Discard your unsaved changes?</p>
            <div className="actions">
              <Button type="button" className="danger" onClick={onClose}>
                Discard changes
              </Button>
              <Button type="button" ref={keepEditing} onClick={() => setConfirmDiscard(false)}>
                Keep editing
              </Button>
            </div>
          </div>
        )}
        {!canSend && (
          <p className="capability-note">
            Group chats are unavailable right now. Try again once WildBots is connected.
          </p>
        )}
        {saved ? (
          <p>
            {saved.name} · {saved.botIds.length} assistants. The saved request will be checked with
            WildBots.
          </p>
        ) : (
          <>
            <label>
              Name
              <input
                value={name}
                maxLength={GROUP_LIMITS.maxName}
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <fieldset>
              <legend>
                Choose {GROUP_LIMITS.minMembers}–{GROUP_LIMITS.maxMembers} assistants{" "}
                <span role="status">· {members.length} chosen</span>
              </legend>
              {choices.map((bot) => (
                <label key={bot.id}>
                  <input
                    type="checkbox"
                    checked={members.includes(bot.id)}
                    disabled={
                      busy ||
                      (members.length === GROUP_LIMITS.maxMembers && !members.includes(bot.id))
                    }
                    onChange={(event) =>
                      setMembers((current) =>
                        event.target.checked
                          ? [...current, bot.id]
                          : current.filter((id) => id !== bot.id),
                      )
                    }
                  />
                  <span aria-hidden="true">
                    <Avatar
                      avatar={bot.avatar}
                      name={bot.name}
                      botId={bot.id}
                      size={24}
                      reducedMotion
                    />
                  </span>
                  {bot.name}
                </label>
              ))}
            </fieldset>
            {members.length === GROUP_LIMITS.maxMembers && (
              <p className="muted" role="status">
                Six assistants selected. Deselect one to choose another.
              </p>
            )}
            {members.some((id) =>
              bootstrap.bots.some((bot) => bot.id === id && !bot.shared && bot.ownerId),
            ) && (
              <p className="muted">
                Only you will see this group, because it includes your personal assistant.
              </p>
            )}
          </>
        )}
        <div className="actions">
          <button type="button" onClick={onClose}>
            {saved ? "Not now" : "Cancel"}
          </button>
          {saved && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                try {
                  localStorage.removeItem(createKey);
                } catch {
                  /* Ignore storage cleanup failure when discarding locally. */
                }
                pendingAttempt.current = null;
                setName(saved.name);
                setMembers(saved.botIds);
                setSaved(null);
                action.setError("");
              }}
            >
              Discard saved request
            </button>
          )}
          <button
            type="submit"
            className="primary"
            disabled={
              busy ||
              !writable ||
              (!saved && (members.length < GROUP_LIMITS.minMembers || !name.trim()))
            }
          >
            {saved ? "Retry saved group request" : "Create group"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
