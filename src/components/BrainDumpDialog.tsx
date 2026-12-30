import { useEffect, useId, useState, type RefObject } from "react";
import { request } from "../client-api";
import { buildBrainDumpPrompt, MAX_BRAIN_DUMP_TEXT } from "../shared/brain-dump";
import type { Bot } from "../shared/types";
import { brainDumpKey } from "../app/storage";
import { imeKey } from "../app/ime";
import { useCloseRequest, type SheetClose } from "../app/close-request";
import { createDictation, useVoiceSlot, useDictationSession, type Dictation } from "./dictation";
import { VoiceControls, DictationBanner } from "./VoiceControls";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import { Textarea } from "./ui/textarea";

type Capture = { text: string; requestId?: string; checking?: boolean; interrupted?: boolean };

function readCapture(key: string): Capture {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (value && typeof value === "object" && "text" in value && typeof value.text === "string") {
      const record = value as Record<string, unknown>;
      return {
        text: value.text,
        ...(typeof record.requestId === "string" ? { requestId: record.requestId } : {}),
        ...(typeof record.checking === "boolean" ? { checking: record.checking } : {}),
        ...(typeof record.interrupted === "boolean" ? { interrupted: record.interrupted } : {}),
      };
    }
  } catch {
    // Storage may be unavailable.
  }
  return { text: "" };
}

export function BrainDumpDialog({
  main,
  userId,
  voiceSupported,
  closer,
  chatDictation,
  onClose,
  onSubmitted,
}: {
  main: Bot;
  userId: string;
  voiceSupported: boolean;
  closer?: RefObject<SheetClose | null>;
  chatDictation?: Dictation;
  onClose: () => void;
  onSubmitted: (botId: string) => void;
}) {
  const titleId = useId();
  const fieldId = useId();
  const key = brainDumpKey(userId, main.id);
  const [capture, setCapture] = useState(() => readCapture(key));
  const { text, checking, interrupted } = capture;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [voice] = useState(createDictation);
  const slot = useVoiceSlot(voice, main.id);
  const voicePending = slot.state !== "idle" || !!slot.recording;
  const chatSession = useDictationSession(chatDictation);
  const blocked = busy || voicePending;
  useCloseRequest(closer, (onStay) => (blocked ? onStay() : onClose()));
  useEffect(() => {
    voice.configure({
      deliver: (_, transcript) => {
        setCapture((current) => ({
          text: [current.text.trim(), transcript.trim()].filter(Boolean).join("\n\n"),
        }));
        return true;
      },
    });
    return () => voice.dispose();
  }, [voice]);

  useEffect(() => {
    try {
      if (text) sessionStorage.setItem(key, JSON.stringify(capture));
      else sessionStorage.removeItem(key);
    } catch {
      /* Storage unavailable. */
    }
  }, [capture, text, key]);

  async function submit(event?: React.SubmitEvent<HTMLFormElement>) {
    event?.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || blocked || text.length > MAX_BRAIN_DUMP_TEXT) return;
    setBusy(true);
    setError("");
    try {
      const requestId = !interrupted && capture.requestId ? capture.requestId : crypto.randomUUID();
      // Preserve the ID even when the network loses a successful response.
      setCapture(checking ? { text, requestId, checking } : { text, requestId });
      const receipt = checking
        ? await request("GET /submissions/:id", { params: { id: requestId } })
        : await request("POST /bots/:id/messages", {
            params: { id: main.id },
            body: { requestId, text: buildBrainDumpPrompt(trimmed), attachments: [] },
          });
      if (
        receipt.requestId !== requestId ||
        receipt.status !== "accepted" ||
        receipt.turn === "none"
      ) {
        const rejected = receipt.requestId === requestId && receipt.status === "rejected";
        const wasInterrupted = receipt.requestId === requestId && receipt.status === "interrupted";
        setCapture(
          rejected
            ? { text }
            : wasInterrupted
              ? { text, interrupted: true }
              : { text, requestId, checking: true },
        );
        setError(
          receipt.message ??
            (rejected
              ? "The assistant declined this request."
              : wasInterrupted
                ? "This request was interrupted before finishing. Review the chat for partial work before sending again."
                : "Could not confirm delivery."),
        );
        setBusy(false);
        return;
      }
      try {
        sessionStorage.removeItem(key);
      } catch {
        /* Storage unavailable. */
      }
      onSubmitted(main.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send brain dump.");
      setBusy(false);
    }
  }

  return (
    <Dialog
      className="settings-sheet brain-dump-dialog"
      aria-labelledby={titleId}
      initialFocus={`#${CSS.escape(fieldId)}`}
      onCancel={(event) => {
        event.preventDefault();
        if (!blocked) onClose();
      }}
      onClose={onClose}
    >
      <header className="sheet-header">
        <h2 id={titleId}>Brain dump to {main.name}</h2>
        <Button
          className="sheet-close"
          aria-label="Close brain dump"
          disabled={blocked}
          onClick={onClose}
        >
          <Icon name="close" />
        </Button>
      </header>
      <form
        className="sheet-body brain-dump-form grid gap-3"
        onSubmit={(event) => void submit(event)}
      >
        <p className="muted">
          Drop messy thoughts, errands, emails to send, or follow-ups. {main.name} will split them
          into tracked tasks, specialist hand-offs, and ready-to-review cards.
        </p>
        <label htmlFor={fieldId} className="sr-only">
          Brain dump notes
        </label>
        <Textarea
          id={fieldId}
          rows={6}
          disabled={busy}
          maxLength={MAX_BRAIN_DUMP_TEXT}
          value={text}
          placeholder="Reply to Sarah about Thursday, schedule the vet checkup, compare solar quotes…"
          onChange={(event) => setCapture({ text: event.target.value })}
          onKeyDown={(event) => {
            if (imeKey(event.nativeEvent)) return;
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {checking && (
          <p role="status">
            Delivery is uncertain. Check the chat before editing. Changing the notes starts a new
            request.
          </p>
        )}
        {interrupted && (
          <p role="status">
            This request was interrupted before finishing. Some work may already be in chat. Review
            the chat before starting a new request.
          </p>
        )}
        {error && <FormMessage tone="error">{error}</FormMessage>}
        {text.length > MAX_BRAIN_DUMP_TEXT && (
          <FormMessage tone="error">
            Shorten your notes to 20,000 characters before sending.
          </FormMessage>
        )}
        {voiceSupported &&
          (chatSession && chatDictation ? (
            <DictationBanner dictation={chatDictation} openChat={onSubmitted} />
          ) : (
            <VoiceControls
              botId={main.id}
              name={main.name}
              avatar={main.avatar}
              dictation={voice}
              disabled={busy}
            />
          ))}
        <div className="brain-dump-actions flex flex-wrap justify-end gap-2">
          {(checking || interrupted) && (
            <Button type="button" disabled={blocked} onClick={() => onSubmitted(main.id)}>
              Review in chat
            </Button>
          )}
          <Button
            type="submit"
            className="primary"
            disabled={blocked || !text.trim() || text.length > MAX_BRAIN_DUMP_TEXT}
          >
            <Icon name="sparkle" size={16} />{" "}
            {checking
              ? busy
                ? "Checking…"
                : "Check delivery"
              : interrupted
                ? busy
                  ? "Sending…"
                  : "Send as new request"
                : busy
                  ? "Sending…"
                  : `Triage with ${main.name}`}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
