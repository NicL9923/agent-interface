import { useId } from "react";
import { Dialog, type DialogFocusTarget } from "./ui/dialog";
import { Button } from "./ui/button";

export function SettingsConfirmation({
  title,
  detail,
  error,
  blockDismiss = false,
  confirmLabel,
  cancelLabel = "Keep editing",
  danger = false,
  busy,
  onConfirm,
  onCancel,
  fallbackFocus,
  className = "",
}: {
  title: string;
  detail: string;
  error?: string;
  blockDismiss?: boolean;
  confirmLabel: string;
  cancelLabel?: string;
  danger?: boolean;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  fallbackFocus: DialogFocusTarget;
  className?: string;
}) {
  const titleId = useId(),
    detailId = useId();
  return (
    <Dialog
      className={`confirm-dialog settings-confirmation max-h-[calc(100dvh-32px)] overflow-auto [&_.actions]:flex-wrap [&_.actions>button]:min-h-[44px] [&_.actions>button]:flex-[1_1_9rem] [&_h2]:[overflow-wrap:anywhere] [&_p]:leading-[1.55] [&_p]:[overflow-wrap:anywhere] ${className}`}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={detailId}
      initialFocus="[data-confirm-default]"
      fallbackFocus={fallbackFocus}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!blockDismiss) onCancel();
      }}
      onClose={(event) => {
        event.stopPropagation();
        if (!blockDismiss) onCancel();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      <p id={detailId}>{detail}</p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <div className="actions">
        <Button data-confirm-default disabled={blockDismiss} onClick={onCancel}>
          {cancelLabel}
        </Button>
        <Button className={danger ? "danger" : "primary"} disabled={busy} onClick={onConfirm}>
          {confirmLabel}
        </Button>
      </div>
    </Dialog>
  );
}
