import type { RefObject } from "react";
import type { Bootstrap, Bot } from "../../shared/types";
import type { SettingsTab } from "../view";
import { SettingsConfirmation } from "../../components/SettingsConfirmation";
import { Button } from "../../components/ui/button";
import { sharingTurnsOff } from "../../shared/main-assistant";

export type SettingsPlace = SettingsTab | "index";

export type SettingsConfirmationState =
  | { kind: "discard" | "personal" | "main" }
  | { kind: "model"; message: string }
  | { kind: "memory"; place: SettingsPlace }
  | { kind: "routine"; place: SettingsPlace };

export function SettingsConfirmations({
  confirmation,
  existing,
  savedName,
  bootstrap,
  busy,
  avatarFailure,
  keepEditingRef,
  dialogRef,
  onDiscardClose,
  onResumeEditing,
  onCancelMemory,
  onConfirmMemory,
  onCancelRoutine,
  onConfirmRoutine,
  onCancelPersonal,
  onConfirmPersonal,
  onCancelMain,
  onConfirmMain,
  onCancelModel,
  onConfirmModel,
  onRetryAvatar,
}: {
  confirmation: SettingsConfirmationState | null;
  existing: Bot | null;
  savedName: string;
  bootstrap: Bootstrap;
  busy: boolean;
  avatarFailure: string;
  keepEditingRef: RefObject<HTMLButtonElement | null>;
  dialogRef: RefObject<HTMLDialogElement | null>;
  onDiscardClose: () => void;
  onResumeEditing: () => void;
  onCancelMemory: () => void;
  onConfirmMemory: (place: SettingsPlace) => void;
  onCancelRoutine: () => void;
  onConfirmRoutine: (place: SettingsPlace) => void;
  onCancelPersonal: () => void;
  onConfirmPersonal: () => void;
  onCancelMain: () => void;
  onConfirmMain: () => void;
  onCancelModel: () => void;
  onConfirmModel: () => void;
  onRetryAvatar: () => void;
}) {
  const saveOrTitleFocus = () =>
    dialogRef.current?.querySelector<HTMLElement>("[data-settings-save]:not(:disabled)") ??
    dialogRef.current?.querySelector<HTMLElement>("#assistant-settings-title") ??
    null;
  const turnsOff = sharingTurnsOff({
    checkIns: bootstrap.preferences.checkIns?.enabled === true,
    morningBrief: bootstrap.preferences.morningBrief?.enabled === true,
  });

  return (
    <>
      {confirmation?.kind === "discard" && (
        <div className="capability-note" role="alert">
          <p>Discard your unsaved changes?</p>
          <div className="actions">
            <Button type="button" className="danger" onClick={onDiscardClose}>
              Discard changes
            </Button>
            <Button type="button" ref={keepEditingRef} onClick={onResumeEditing}>
              Keep editing
            </Button>
          </div>
        </div>
      )}
      {confirmation?.kind === "memory" && (
        <SettingsConfirmation
          title="Leave memory without saving?"
          detail="Your unsaved memory edits will be lost. Save them before leaving if you want to keep them."
          confirmLabel="Discard edits and leave"
          danger
          busy={false}
          fallbackFocus={() =>
            dialogRef.current?.querySelector<HTMLElement>("#assistant-settings-title") ?? null
          }
          onCancel={onCancelMemory}
          onConfirm={() => onConfirmMemory(confirmation.place)}
        />
      )}
      {confirmation?.kind === "routine" && (
        <SettingsConfirmation
          title="Leave routines without saving?"
          detail="Your unsaved routine edits will be lost. Save them before leaving if you want to keep them."
          confirmLabel="Discard edits and leave"
          danger
          busy={false}
          fallbackFocus={() =>
            dialogRef.current?.querySelector<HTMLElement>("#assistant-settings-title") ?? null
          }
          onCancel={onCancelRoutine}
          onConfirm={() => onConfirmRoutine(confirmation.place)}
        />
      )}
      {confirmation?.kind === "personal" && existing && (
        <SettingsConfirmation
          title={`Make ${savedName} personal?`}
          detail="It will disappear for the rest of the household, along with its conversation, routines and group chats."
          confirmLabel="Make it personal"
          danger
          busy={busy}
          fallbackFocus={saveOrTitleFocus}
          onCancel={onCancelPersonal}
          onConfirm={onConfirmPersonal}
        />
      )}
      {confirmation?.kind === "main" && existing && (
        <SettingsConfirmation
          title={`Share ${savedName} with the household?`}
          detail={
            bootstrap.preferences.mainBotId === existing.id
              ? `${savedName} is your main assistant. Sharing it ends that${turnsOff ? ` and turns off its ${turnsOff}` : ""}, and everyone in the household will see its chat.`
              : `${savedName} still has check-ins or a morning brief from when it was your main assistant. Sharing it turns that off, and everyone in the household will see its chat.`
          }
          confirmLabel="Share it"
          danger
          busy={busy}
          fallbackFocus={saveOrTitleFocus}
          onCancel={onCancelMain}
          onConfirm={onConfirmMain}
        />
      )}
      {confirmation?.kind === "model" && (
        <SettingsConfirmation
          title="Use this model?"
          detail={confirmation.message}
          confirmLabel="Confirm this model"
          busy={busy}
          fallbackFocus={saveOrTitleFocus}
          onCancel={onCancelModel}
          onConfirm={onConfirmModel}
        />
      )}
      {avatarFailure && existing && (
        <div className="capability-note avatar-failure" role="alert">
          <p>
            {existing.name} was created, but its avatar didn't save: {avatarFailure} Your choice is
            still here.
          </p>
          <div className="actions">
            <Button type="button" className="primary" disabled={busy} onClick={onRetryAvatar}>
              Retry avatar
            </Button>
          </div>
        </div>
      )}
    </>
  );
}
