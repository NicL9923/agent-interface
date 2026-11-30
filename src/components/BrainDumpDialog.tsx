import { useEffect, useId, useRef, useState } from "react";
import { api, request } from "../client-api";
import { buildBrainDumpPrompt, MAX_BRAIN_DUMP_TEXT } from "../shared/brain-dump";
import type { Bot } from "../shared/types";
import type { VoiceTranscript } from "../shared/voice";
import { Icon } from "./Icon";
import { Button } from "./ui/button";
import { Dialog } from "./ui/dialog";
import { FormMessage } from "./ui/form-message";
import { Textarea } from "./ui/textarea";

const draftStorageKey = (botId: string) => `wildbots:braindump:${botId}`;

export function BrainDumpDialog({
  main,
  voiceSupported,
  onClose,
  onSubmitted,
}: {
  main: Bot;
  voiceSupported: boolean;
  onClose: () => void;
  onSubmitted: (botId: string) => void;
}) {
  const titleId = useId();
  const fieldId = useId();
  const [text, setText] = useState(() => {
    try {
      return sessionStorage.getItem(draftStorageKey(main.id)) ?? "";
    } catch {
      return "";
    }
  });
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [error, setError] = useState("");
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const abortedRef = useRef(false);
  const chunksRef = useRef<Blob[]>([]);

  useEffect(() => {
    try {
      if (text) sessionStorage.setItem(draftStorageKey(main.id), text);
      else sessionStorage.removeItem(draftStorageKey(main.id));
    } catch {
      /* Storage unavailable. */
    }
  }, [text, main.id]);

  useEffect(
    () => () => {
      abortedRef.current = true;
      if (recorderRef.current && recorderRef.current.state !== "inactive") {
        try {
          recorderRef.current.stop();
        } catch {
          /* Ignore recorder already stopped. */
        }
      }
      recorderRef.current = null;
      streamRef.current?.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    },
    [],
  );

  async function toggleRecord() {
    if (recording && recorderRef.current) {
      recorderRef.current.stop();
      setRecording(false);
      return;
    }
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("Voice recording is not available in this browser.");
      return;
    }
    setError("");
    abortedRef.current = false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (abortedRef.current) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      streamRef.current = stream;
      const mimeType =
        typeof MediaRecorder !== "undefined" && typeof MediaRecorder.isTypeSupported === "function"
          ? ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((type) =>
              MediaRecorder.isTypeSupported(type),
            )
          : undefined;
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) chunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        stream.getTracks().forEach((track) => track.stop());
        if (streamRef.current === stream) streamRef.current = null;
        if (abortedRef.current) return;
        const blob = new Blob(chunksRef.current, { type: recorder.mimeType || "audio/webm" });
        if (!blob.size) return;
        setTranscribing(true);
        const form = new FormData();
        form.append("audio", blob, "recording");
        void api<VoiceTranscript>(`/bots/${encodeURIComponent(main.id)}/voice/transcribe`, {
          method: "POST",
          body: form,
        })
          .then((result) => {
            if (abortedRef.current) return;
            if (result.text.trim()) {
              setText((current) =>
                current.trim() ? `${current.trim()}\n\n${result.text.trim()}` : result.text.trim(),
              );
            }
          })
          .catch((err: unknown) => {
            if (!abortedRef.current)
              setError(err instanceof Error ? err.message : "Could not transcribe voice note.");
          })
          .finally(() => {
            if (!abortedRef.current) setTranscribing(false);
          });
      };
      recorderRef.current = recorder;
      recorder.start();
      setRecording(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Microphone access was denied.");
    }
  }

  async function submit(event?: React.FormEvent) {
    event?.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || busy || recording || transcribing) return;
    setBusy(true);
    setError("");
    try {
      await request("POST /bots/:id/messages", {
        params: { id: main.id },
        body: {
          requestId: crypto.randomUUID(),
          text: buildBrainDumpPrompt(trimmed),
          attachments: [],
        },
      });
      try {
        sessionStorage.removeItem(draftStorageKey(main.id));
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
      onCancel={onClose}
      onClose={onClose}
    >
      <header className="sheet-header">
        <h2 id={titleId}>Brain dump to {main.name}</h2>
        <Button className="sheet-close" aria-label="Close brain dump" onClick={onClose}>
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
          maxLength={MAX_BRAIN_DUMP_TEXT}
          value={text}
          placeholder="Reply to Sarah about Thursday, schedule the vet checkup, compare solar quotes…"
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              void submit();
            }
          }}
        />
        {error && <FormMessage tone="error">{error}</FormMessage>}
        <div className="brain-dump-actions flex flex-wrap justify-end gap-2">
          {voiceSupported && (
            <Button disabled={busy || transcribing} onClick={() => void toggleRecord()}>
              <Icon name={recording ? "stop" : "mic"} size={16} />{" "}
              {recording ? "Stop recording" : transcribing ? "Transcribing…" : "Dictate"}
            </Button>
          )}
          <Button
            type="submit"
            className="primary"
            disabled={busy || recording || transcribing || !text.trim()}
          >
            <Icon name="sparkle" size={16} /> {busy ? "Sending…" : `Triage with ${main.name}`}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
