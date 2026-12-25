import { useEffect, useId, useRef, useState } from "react";
import { request } from "../client-api";
import { useAction } from "../app/use-action";
import { CHANNEL_DESCRIPTION_MAX, CHANNEL_TOPIC_MAX } from "../shared/channels";
import type { Bot } from "../shared/types";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import { Input } from "./ui/input";
import { Textarea } from "./ui/textarea";

export function ChannelCreateDialog({
  main,
  onClose,
  onCreated,
}: {
  main: Bot;
  onClose: () => void;
  onCreated: (botId: string) => void;
}) {
  const titleId = useId();
  const topicId = useId();
  const [topic, setTopic] = useState("");
  const [description, setDescription] = useState("");
  const create = useAction();
  const { busy, error } = create;
  const pendingRequest = useRef<{ key: string; requestId: string } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const keepEditing = useRef<HTMLButtonElement>(null);
  const unsaved = topic.trim() !== "" || description.trim() !== "";
  const showingConfirmDiscard = confirmDiscard && unsaved;
  useEffect(() => {
    if (showingConfirmDiscard) keepEditing.current?.focus();
  }, [showingConfirmDiscard]);
  const requestClose = () => {
    if (busy) return;
    if (unsaved) setConfirmDiscard(true);
    else onClose();
  };

  function submit(event: React.FormEvent) {
    event.preventDefault();
    const cleaned = topic.trim().replace(/^#+/, "").trim();
    const trimmedDescription = description.trim();
    if (!cleaned || busy) return;
    const key = JSON.stringify([cleaned, trimmedDescription]);
    if (pendingRequest.current?.key !== key) {
      pendingRequest.current = { key, requestId: crypto.randomUUID() };
    }
    const { requestId } = pendingRequest.current;
    void create.run(
      () =>
        request("POST /channels", {
          body: {
            requestId,
            topic: cleaned,
            ...(trimmedDescription ? { description: trimmedDescription } : {}),
          },
        }),
      {
        onSuccess: (result) => {
          pendingRequest.current = null;
          onCreated(result.bot.id);
        },
        onError: (err) => (err instanceof Error ? err.message : "Could not create topic channel."),
      },
    );
  }

  return (
    <Dialog
      ref={dialog}
      className="settings-sheet channel-create-dialog"
      aria-labelledby={titleId}
      initialFocus={`#${CSS.escape(topicId)}`}
      onCancel={(event) => {
        if (busy) {
          event.preventDefault();
          return;
        }
        if (!unsaved) return onClose();
        event.preventDefault();
        setConfirmDiscard(true);
      }}
      onClose={() => {
        if (dialog.current?.open) return;
        if (busy) {
          dialog.current?.showModal();
          return;
        }
        if (!unsaved) return onClose();
        dialog.current?.showModal();
        setConfirmDiscard(true);
      }}
    >
      <header className="sheet-header">
        <h2 id={titleId}>New topic channel</h2>
        <Button className="sheet-close" aria-label="Close channel creator" onClick={requestClose}>
          <Icon name="close" />
        </Button>
      </header>
      <form className="sheet-body brain-dump-form grid gap-3" onSubmit={submit}>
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
        <p className="muted">
          Create a focused space under {main.name}. It inherits your model, integrations, and shared
          personal memory automatically.
        </p>
        <label htmlFor={topicId} className="channel-field grid gap-1.5 text-sm">
          <span>Topic</span>
          <Input
            id={topicId}
            maxLength={CHANNEL_TOPIC_MAX}
            placeholder="Finances, House Reno, Summer Trip…"
            value={topic}
            onChange={(event) => setTopic(event.target.value)}
          />
        </label>
        <label className="channel-field grid gap-1.5 text-sm">
          <span>Focus (optional)</span>
          <Textarea
            rows={3}
            maxLength={CHANNEL_DESCRIPTION_MAX}
            placeholder="What should stay organized in this channel?"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <div className="brain-dump-actions flex flex-wrap justify-end gap-2">
          <Button disabled={busy} onClick={requestClose}>
            Cancel
          </Button>
          <Button type="submit" className="primary" disabled={busy || !topic.trim()}>
            {busy ? "Creating…" : "Create channel"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
