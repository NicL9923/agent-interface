import { useSyncExternalStore } from "react";
import { api } from "../client-api.js";
import { prepareLocalDictation, startLocalDictation } from "./local-dictation";
import { talkLive } from "../app/talk-live.js";
import type { Avatar as AvatarConfig } from "../shared/types";
import { MAX_RECORDING_SECONDS, MAX_VOICE_BYTES, STOP_SPEECH } from "../shared/voice.js";
import type { VoiceState, VoiceTranscript } from "../shared/voice.js";

/** What one chat's voice controls show: its state, and what is left from its last dictation. */
export type VoiceSlot = {
  readonly state: VoiceState;
  readonly elapsed: number;
  readonly error: string;
  readonly notice: string;
  /** A recording kept for an explicit retry, after a failed or deferred transcription. */
  readonly recording: Blob | null;
};

/** The dictation in progress, bound to the chat it started in. */
export type DictationSession = {
  readonly botId: string;
  readonly name?: string | undefined;
  readonly avatar?: AvatarConfig | undefined;
};

/**
 * One microphone, so one dictation at a time, bound to the chat that started it. It outlives that
 * chat's composer: the person can open another chat while dictating, see which chat is recording,
 * and the transcript still lands in the draft it was meant for.
 */
export type Dictation = {
  slot: (botId: string) => VoiceSlot;
  active: () => DictationSession | null;
  subscribe: (listener: () => void) => () => void;
  /**
   * How a transcript reaches a chat's draft, where `deliver` returning false keeps the recording for
   * a retry, and whether a transcription would fail for the connection now.
   */
  configure: (hooks: Partial<DictationHooks>) => void;
  start: (botId: string, who?: Omit<DictationSession, "botId">) => Promise<void>;
  /** Stops the recording in progress, which then transcribes. */
  stop: () => void;
  /** Discards the dictation in progress for this chat, if it is this chat's. */
  cancel: (botId: string) => void;
  retry: (botId: string, who?: Omit<DictationSession, "botId">) => void;
  discard: (botId: string) => void;
  clearNotice: (botId: string) => void;
  /** Ends any dictation and forgets every chat's leftovers, such as when the account changes. */
  dispose: () => void;
};

export type DictationHooks = {
  deliver: (botId: string, text: string) => boolean;
  connectionLost: () => boolean;
};

export const IDLE_VOICE: VoiceSlot = {
  state: "idle",
  elapsed: 0,
  error: "",
  notice: "",
  recording: null,
};

const failure = (error: unknown) =>
  error instanceof Error ? error.message : "Voice could not be completed. Your draft is kept.";

type Run = {
  botId: string;
  who: DictationSession;
  generation: number;
  localOnly: boolean;
  local?: ReturnType<typeof startLocalDictation> | undefined;
  recorder?: MediaRecorder | undefined;
  stream?: MediaStream | undefined;
  timer?: ReturnType<typeof setInterval> | undefined;
  request?: AbortController | undefined;
  discarded: boolean;
};

export function createDictation(): Dictation {
  const slots = new Map<string, VoiceSlot>();
  const listeners = new Set<() => void>();
  let run: Run | null = null;
  let generation = 0;
  const hooks: DictationHooks = { deliver: () => false, connectionLost: () => false };
  const offline = () => hooks.connectionLost() || navigator.onLine === false;
  const emit = () => {
    for (const listener of [...listeners]) listener();
  };
  const slot = (botId: string) => slots.get(botId) ?? IDLE_VOICE;
  const patch = (botId: string, change: Partial<VoiceSlot>) => {
    const current = slot(botId);
    const next = { ...current, ...change };
    if ((Object.keys(change) as (keyof VoiceSlot)[]).every((key) => current[key] === next[key]))
      return;
    const empty = (Object.keys(IDLE_VOICE) as (keyof VoiceSlot)[]).every(
      (key) => next[key] === IDLE_VOICE[key],
    );
    if (empty) slots.delete(botId);
    else slots.set(botId, next);
    emit();
  };
  const releaseMic = (current: Run) => {
    clearInterval(current.timer);
    current.timer = undefined;
    // MediaRecorder may deliver its final chunk after the connection has recovered.
    current.localOnly ||= offline();
    if (current.discarded) current.local?.abort();
    else current.local?.stop();
    current.stream?.getTracks().forEach((track) => track.stop());
    current.stream = undefined;
  };
  const end = (current: Run) => {
    if (run !== current) return;
    run = null;
    emit();
  };
  const abort = () => {
    const current = run;
    if (!current) return;
    generation++;
    current.discarded = true;
    current.request?.abort();
    if (current.recorder && current.recorder.state !== "inactive") current.recorder.stop();
    releaseMic(current);
    run = null;
    patch(current.botId, { state: "idle" });
    emit();
  };

  async function transcribe(current: Run, blob: Blob) {
    const { botId } = current;
    const controller = new AbortController();
    current.request = controller;
    patch(botId, { error: "", notice: "", recording: blob, state: "transcribing" });
    try {
      let text: string;
      if (current.localOnly || offline()) {
        text = (await current.local?.result) ?? "";
        if (generation !== current.generation) return;
        if (!text) {
          patch(botId, {
            error: offline()
              ? "Connection unavailable. Your recording is kept here. Retry when connected to send it for transcription."
              : "On-device transcription unavailable. Your recording is kept here. Retry to send it for transcription.",
          });
          return;
        }
      } else {
        const form = new FormData();
        form.append("audio", blob, "recording");
        const result = await api<VoiceTranscript>(
          `/bots/${encodeURIComponent(botId)}/voice/transcribe`,
          { method: "POST", body: form, signal: controller.signal },
        );
        text = result.text;
      }
      if (generation !== current.generation) return;
      if (!text.trim())
        patch(botId, { notice: "No speech detected. Try recording again.", recording: null });
      else if (hooks.deliver(botId, text))
        patch(botId, { recording: null, notice: "Added to your draft. Review it before sending." });
      else
        patch(botId, {
          error:
            "The transcript could not be added to this draft. Your recording is kept here for retry.",
        });
    } catch (e) {
      if (generation === current.generation && !controller.signal.aborted)
        patch(botId, { error: `${failure(e)} Your recording is kept here for retry.` });
    } finally {
      if (generation === current.generation) {
        current.request = undefined;
        patch(botId, { state: "idle" });
        end(current);
      }
    }
  }

  const dictation: Dictation = {
    slot,
    active: () => run?.who ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    configure(change) {
      Object.assign(hooks, change);
    },
    async start(botId, who = {}) {
      if (run || slot(botId).recording || talkLive()) return;
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        patch(botId, {
          error:
            "Recording needs a browser with microphone support and a secure connection. You can still type your message.",
        });
        return;
      }
      const current: Run = {
        botId,
        who: { ...who, botId },
        generation: ++generation,
        discarded: false,
        // Reconnecting during the permission prompt or capture cannot authorize an upload.
        localOnly: offline(),
      };
      run = current;
      // Speech from a reply must not end up in the recording.
      window.dispatchEvent(new Event(STOP_SPEECH));
      patch(botId, { error: "", notice: "", elapsed: 0, state: "requesting" });
      const live = () => generation === current.generation;
      try {
        const local = current.localOnly ? prepareLocalDictation() : undefined;
        const input = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!live()) {
          input.getTracks().forEach((track) => track.stop());
          return;
        }
        current.stream = input;
        current.localOnly ||= offline();
        if (current.localOnly) {
          const recognition = await (local ?? prepareLocalDictation());
          if (!live()) return;
          const track = input.getTracks()[0];
          if (recognition && track) current.local = startLocalDictation(recognition, track);
        }
        const mimeType = ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"].find(
          (mime) => MediaRecorder.isTypeSupported(mime),
        );
        const recorder = new MediaRecorder(input, mimeType ? { mimeType } : undefined);
        current.recorder = recorder;
        const chunks: Blob[] = [];
        let bytes = 0;
        recorder.ondataavailable = (event) => {
          if (!event.data.size || !live()) return;
          bytes += event.data.size;
          if (bytes > MAX_VOICE_BYTES) {
            current.discarded = true;
            patch(botId, {
              error: "This recording reached the 8 MB limit. Try a shorter recording.",
            });
            if (recorder.state !== "inactive") recorder.stop();
            releaseMic(current);
            return;
          }
          chunks.push(event.data);
        };
        recorder.onerror = () => {
          if (!live()) return;
          abort();
          patch(botId, {
            error: "The microphone stopped recording. Try recording again. Your draft is kept.",
          });
        };
        recorder.onstop = () => {
          if (!live()) return;
          releaseMic(current);
          current.recorder = undefined;
          if (current.discarded) {
            patch(botId, { state: "idle" });
            end(current);
            return;
          }
          const blob = new Blob(chunks, {
            type: recorder.mimeType || chunks[0]?.type || "audio/webm",
          });
          if (!blob.size) {
            patch(botId, { notice: "No audio was captured. Try recording again.", state: "idle" });
            end(current);
            return;
          }
          void transcribe(current, blob);
        };
        recorder.start(1000);
        patch(botId, { state: "recording" });
        const started = Date.now();
        current.timer = setInterval(() => {
          const seconds = Math.floor((Date.now() - started) / 1000);
          patch(botId, { elapsed: seconds });
          if (seconds >= MAX_RECORDING_SECONDS && recorder.state !== "inactive") {
            recorder.stop();
            releaseMic(current);
          }
        }, 500);
      } catch (e) {
        if (!live()) return;
        current.discarded = true;
        releaseMic(current);
        const name = e instanceof DOMException ? e.name : "";
        patch(botId, {
          state: "idle",
          error:
            name === "NotAllowedError"
              ? "Microphone permission was denied. Allow it in your browser settings, then try again."
              : name === "NotFoundError"
                ? "No microphone was found. Connect one, then try again."
                : failure(e),
        });
        end(current);
      }
    },
    stop() {
      const current = run;
      if (current?.recorder?.state !== "recording") return;
      current.recorder.stop();
      releaseMic(current);
    },
    cancel(botId) {
      if (run?.botId === botId) abort();
    },
    retry(botId, who = {}) {
      const kept = slot(botId).recording;
      if (!kept || run) return;
      run = {
        botId,
        who: { ...who, botId },
        generation: ++generation,
        discarded: false,
        localOnly: false,
      };
      void transcribe(run, kept);
    },
    discard(botId) {
      patch(botId, { recording: null, error: "" });
    },
    clearNotice(botId) {
      if (slot(botId).notice) patch(botId, { notice: "" });
    },
    dispose() {
      abort();
      if (!slots.size) return;
      slots.clear();
      emit();
    },
  };
  return dictation;
}

const noStore = () => () => {};
const noSlot = () => IDLE_VOICE;
const noSession = () => null;

/** One chat's voice controls, re-rendered only when that chat's dictation changes. */
export function useVoiceSlot(dictation: Dictation | undefined, botId: string) {
  const read = dictation ? () => dictation.slot(botId) : noSlot;
  return useSyncExternalStore(dictation?.subscribe ?? noStore, read, read);
}

/** The dictation in progress anywhere, so another chat can say which one is recording. */
export function useDictationSession(dictation: Dictation | undefined) {
  const read = dictation ? dictation.active : noSession;
  return useSyncExternalStore(dictation?.subscribe ?? noStore, read, read);
}
