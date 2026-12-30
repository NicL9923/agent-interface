import { Avatar } from "./Avatar";
import type { Avatar as AvatarConfig } from "../shared/types";
import { useEffect, useInsertionEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "./Icon.js";
import type { VoiceState } from "../shared/voice.js";
import { takesLostFocus } from "../app/keep-focus";
import { createDictation, useDictationSession, useVoiceSlot, type Dictation } from "./dictation";
import { canInstallDictation, installDictation } from "./local-dictation";

export function OfflineDictationSetup() {
  const [state, setState] = useState<"idle" | "busy" | "ready" | "failed">("idle");
  if (!canInstallDictation()) return null;
  return (
    <>
      <h3 className="settings-heading">Offline dictation</h3>
      <div className="settings-group">
        <div className="settings-row">
          <span className="row-text" role="status">
            <strong>{navigator.language}</strong>
            <small>
              {state === "ready"
                ? "Offline dictation is ready on this browser."
                : state === "failed"
                  ? "Couldn’t set up this language. Try again when connected."
                  : "Your browser may download a language pack to transcribe speech on this device."}
            </small>
          </span>
          {state !== "ready" && (
            <button
              type="button"
              disabled={state === "busy"}
              className="min-h-11 text-brand"
              onClick={() => {
                setState("busy");
                void installDictation().then((ok) => setState(ok ? "ready" : "failed"));
              }}
            >
              {state === "busy" ? "Setting up…" : "Set up offline dictation"}
            </button>
          )}
        </div>
      </div>
    </>
  );
}

export interface VoiceControlsProps {
  avatar?: AvatarConfig | undefined;
  name?: string | undefined;
  botId: string;
  disabled?: boolean | undefined;
  /** Offline recordings stay on this device until the person explicitly retries. */
  connectionLost?: boolean | undefined;
  /**
   * The app's dictation, which outlives this chat's controls: a recording keeps going when the person
   * opens another chat, and its transcript lands in this chat's draft through `deliver`. Without it,
   * the controls keep their own, and a recording ends with them.
   */
  dictation?: Dictation | undefined;
  /** Receives the transcript when the controls keep their own dictation. */
  onTranscript?: ((text: string) => void) | undefined;
  onStateChange?: ((state: VoiceState) => void) | undefined;
  /** A control shown beside Record voice, such as live Talk. */
  extra?: ReactNode;
}
const labels: Record<VoiceState, string> = {
  idle: "",
  requesting: "Waiting for microphone permission…",
  recording: "Recording",
  transcribing: "Transcribing…",
};

export function VoiceControls({
  botId,
  disabled = false,
  connectionLost = false,
  dictation,
  onTranscript,
  onStateChange,
  avatar,
  name,
  extra,
}: VoiceControlsProps) {
  const [owned] = useState(() => (dictation ? null : createDictation()));
  const store = dictation ?? owned!;
  const latest = useRef({ onTranscript, onStateChange, connectionLost });
  useInsertionEffect(() => {
    latest.current = { onTranscript, onStateChange, connectionLost };
    owned?.configure({
      connectionLost: () => latest.current.connectionLost,
      deliver: (_, text) => {
        latest.current.onTranscript?.(text);
        return true;
      },
    });
  });
  const voice = useVoiceSlot(store, botId);
  const { state, error, notice, recording, elapsed } = voice;
  // A dictation another chat started keeps going here; these controls say which chat it is.
  const session = useDictationSession(store);
  const elsewhere = session && session.botId !== botId ? session : null;
  const elsewhereVoice = useVoiceSlot(store, elsewhere?.botId ?? "");
  // Controls that keep their own dictation end it with them, or when they move to another chat.
  useEffect(() => {
    if (!owned) return;
    return () => owned.dispose();
  }, [owned, botId]);
  useEffect(() => {
    latest.current.onStateChange?.(state);
  }, [state]);
  useEffect(() => {
    if (disabled && store.slot(botId).state !== "idle") store.cancel(botId);
  }, [disabled, store, botId]);
  // Auto-clear the dictation notice after a few seconds.
  useEffect(() => {
    if (!notice) return;
    const timerId = setTimeout(() => store.clearNotice(botId), 6000);
    return () => clearTimeout(timerId);
  }, [notice, store, botId]);
  const who = { name, avatar };
  const startRecording = () => {
    if (state !== "idle" || disabled || elsewhere) return;
    void store.start(botId, who);
  };
  const stopRecording = () => store.stop();
  const cancel = () => store.cancel(botId);
  const busy = state !== "idle";
  const supported =
    typeof navigator.mediaDevices?.getUserMedia === "function" &&
    typeof MediaRecorder !== "undefined";
  return (
    <div
      className="voice-controls flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 [.composer>&]:contents"
      data-voice-state={state}
    >
      <div className="voice-actions flex flex-nowrap items-center gap-1 [&_button]:flex [&_button]:min-h-[44px] [&_button]:min-w-[44px] [&_button]:items-center [&_button]:justify-center [&_button]:gap-1.5 [&_button]:border-0 [&_button]:p-2 [&_button]:text-xs [&_button]:text-muted-text [&_button:hover:enabled]:text-ink [&_.tool-label]:hidden">
        {state === "recording" ? (
          <button
            key="stop"
            type="button"
            ref={takesLostFocus}
            className="voice-recording !text-danger"
            onClick={stopRecording}
          >
            <span className="sr-only">Stop recording · </span>
            <Icon name="stop" size={16} />
            <span>{elapsed}s</span>
          </button>
        ) : (
          <button
            key="record"
            type="button"
            aria-label="Record voice"
            disabled={disabled || busy || !!recording || !!elsewhere}
            title={
              !supported
                ? "Microphone recording is unavailable in this browser. You can still type."
                : elsewhere
                  ? `Finish dictating for ${elsewhere.name || "the other chat"} first.`
                  : connectionLost
                    ? "Record offline. If on-device transcription is unavailable, retry when connected."
                    : "Record up to two minutes. Review the transcript before sending."
            }
            onClick={startRecording}
          >
            <Icon name="mic" size={18} />
            <span className="tool-label">Record voice</span>
          </button>
        )}
        {extra}
      </div>
      <div className="voice-panel flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-2 py-1.5 empty:hidden [&_button]:min-h-[44px] [&_button]:text-[0.8125rem]">
        {elsewhere && elsewhereVoice.state !== "idle" && (
          <span
            className="voice-elsewhere inline-flex min-w-0 items-center gap-1.5 text-[0.8125rem] text-muted-text"
            data-voice-bot={elsewhere.botId}
          >
            <span
              aria-hidden="true"
              className="h-2 w-2 shrink-0 rounded-full bg-danger motion-safe:animate-[voice-pulse_1.4s_ease-in-out_infinite] motion-reduce:animate-none"
            />
            <span className="truncate" role="status">
              {elsewhereVoice.state === "transcribing"
                ? `Transcribing for ${elsewhere.name || "another chat"}…`
                : elsewhereVoice.state === "requesting"
                  ? `Starting dictation for ${elsewhere.name || "another chat"}…`
                  : `Dictating for ${elsewhere.name || "another chat"}`}
            </span>
            {elsewhereVoice.state === "recording" && (
              <>
                <span aria-hidden="true" className="shrink-0 tabular-nums">
                  · {elsewhereVoice.elapsed}s
                </span>
                <button
                  type="button"
                  className="text-danger"
                  aria-label={`Stop dictating for ${elsewhere.name || "another chat"}`}
                  onClick={stopRecording}
                >
                  Stop
                </button>
              </>
            )}
          </span>
        )}
        {busy && (
          <span
            className={`voice-avatar voice-${state} relative inline-flex rounded-full${state === "recording" ? " after:absolute after:-inset-1 after:rounded-full after:border-2 after:border-brand after:content-[''] motion-safe:after:animate-[voice-pulse_1.4s_ease-in-out_infinite] motion-reduce:after:animate-none" : ""}`}
          >
            <Avatar avatar={avatar} name={name} state="idle" size={24} reducedMotion />
          </span>
        )}
        {busy && (
          <button type="button" onClick={cancel}>
            Cancel voice
          </button>
        )}
        {recording && !busy && (
          <>
            <button
              type="button"
              disabled={disabled || connectionLost}
              onClick={() => store.retry(botId, who)}
            >
              Retry transcription
            </button>
            <button type="button" onClick={() => store.discard(botId)}>
              Discard recording
            </button>
          </>
        )}
        {(busy || notice) && (
          <p
            className="voice-status m-0 basis-full text-[0.8125rem] leading-[1.4] text-muted-text [overflow-wrap:anywhere]"
            role="status"
          >
            {busy ? labels[state] : notice}
            {busy && " · Finish or cancel dictation before sending."}
          </p>
        )}
        {error && (
          <p
            className="voice-error m-0 basis-full text-[0.8125rem] leading-[1.4] text-danger [overflow-wrap:anywhere]"
            role="alert"
          >
            {error}
          </p>
        )}
      </div>
    </div>
  );
}

/** Outside the chat, keep controls reachable in the visible navigation pane. */
export function DictationBanner({
  dictation,
  openChat,
}: {
  dictation: Dictation;
  openChat: (id: string) => void;
}) {
  const session = useDictationSession(dictation);
  const { state, elapsed } = useVoiceSlot(dictation, session?.botId ?? "");
  if (!session || state === "idle") return null;
  const destination = session.name || "another chat";
  return (
    <section
      aria-label="Voice dictation"
      className="m-2 flex shrink-0 flex-wrap items-center gap-x-3 rounded-2xl border border-line bg-raised px-3 py-2 text-sm [&_button]:min-h-11"
    >
      <Icon name="mic" size={18} className="text-danger" />
      <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        {state === "recording"
          ? `Dictating for ${destination} · ${elapsed}s`
          : state === "requesting"
            ? `Starting dictation for ${destination}…`
            : `Transcribing for ${destination}…`}
      </span>
      {state === "recording" ? (
        <button
          type="button"
          className="font-semibold text-brand"
          aria-label="Stop and review"
          onClick={() => {
            dictation.stop();
            openChat(session.botId);
          }}
        >
          Stop and review
        </button>
      ) : (
        <button type="button" onClick={() => openChat(session.botId)}>
          Open draft
        </button>
      )}
      <button type="button" onClick={() => dictation.cancel(session.botId)}>
        Cancel voice
      </button>
    </section>
  );
}
