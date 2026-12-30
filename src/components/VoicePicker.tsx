import { useEffect, useId, useInsertionEffect, useRef, useState } from "react";
import { request } from "../client-api";
import type { Capability } from "../shared/types";
import {
  DEFAULT_GROK_TALK_VOICE,
  DEFAULT_TALK_VOICE,
  GROK_TALK_VOICES,
  STOP_SPEECH,
  TALK_VOICES,
  isGrokTalkVoice,
  talkProviderForVoice,
  type TalkProvider,
  type TalkVoice,
} from "../shared/voice";
import { Icon } from "./Icon";
import { cn } from "../lib/utils";

const title = (voice: string) => (voice[0] ? voice[0].toUpperCase() + voice.slice(1) : voice);
const grokHints: Record<(typeof GROK_TALK_VOICES)[number], string> = {
  eve: "Energetic",
  ara: "Warm",
  rex: "Confident",
  sal: "Balanced",
  leo: "Authoritative",
};

/** One preview at a time, released when the picker closes. */
function usePreview() {
  const [playing, setPlaying] = useState<TalkVoice | null>(null);
  const [failed, setFailed] = useState<TalkVoice | null>(null);
  const audio = useRef<HTMLAudioElement | null>(null);
  const stop = () => {
    const current = audio.current;
    audio.current = null;
    if (current) {
      current.onended = current.onerror = null;
      current.pause();
      current.removeAttribute("src");
      current.load?.();
    }
    setPlaying(null);
  };
  useEffect(() => stop, []);
  const toggle = (voice: TalkVoice) => {
    const same = playing === voice;
    stop();
    setFailed(null);
    if (same) return;
    // A reply being read aloud would play over the preview.
    window.dispatchEvent(new Event(STOP_SPEECH));
    const next = new Audio(`/voice-previews/${voice}.m4a`);
    audio.current = next;
    next.onended = () => {
      if (audio.current === next) {
        audio.current = null;
        setPlaying(null);
      }
    };
    next.onerror = () => {
      if (audio.current === next) {
        stop();
        setFailed(voice);
      }
    };
    setPlaying(voice);
    void next.play().catch(() => {
      if (audio.current === next) {
        stop();
        setFailed(voice);
      }
    });
  };
  return { playing, failed, toggle, stop };
}

/** The voice an assistant speaks with in live Talk. Choosing one saves it; each has a short sample. */
export function VoicePicker({
  botId,
  name,
  voice,
  liveVoice,
  onSaved,
}: {
  botId: string;
  name: string;
  voice?: TalkVoice;
  liveVoice?: Capability;
  onSaved: (voice: TalkVoice) => void;
}) {
  const [chosen, setChosen] = useState<TalkVoice>(voice ?? DEFAULT_TALK_VOICE);
  const [provider, setProvider] = useState<TalkProvider>(() => talkProviderForVoice(voice));
  const [saving, setSaving] = useState<TalkVoice | null>(null);
  const savingRef = useRef(saving);
  useInsertionEffect(() => {
    savingRef.current = saving;
  });
  const [error, setError] = useState("");
  const preview = usePreview();
  const group = useId();
  useEffect(() => {
    if (!savingRef.current) {
      const next = voice ?? DEFAULT_TALK_VOICE;
      setChosen(next);
      setProvider(talkProviderForVoice(next));
    }
  }, [voice]);
  const choose = async (next: TalkVoice) => {
    if (next === chosen || saving) return;
    const previous = chosen;
    setChosen(next);
    setProvider(talkProviderForVoice(next));
    setSaving(next);
    setError("");
    try {
      await request("PUT /bots/:id/voice", { params: { id: botId }, body: { voice: next } });
      onSaved(next);
    } catch (cause) {
      setChosen(previous);
      setProvider(talkProviderForVoice(previous));
      setError(
        `${title(next)} wasn't saved: ${cause instanceof Error ? cause.message : "try again."}`,
      );
    } finally {
      setSaving(null);
    }
  };
  const switchProvider = (next: TalkProvider) => {
    if (next === provider || saving) return;
    preview.stop();
    setProvider(next);
    const defaultForProvider: TalkVoice =
      next === "xai" ? DEFAULT_GROK_TALK_VOICE : DEFAULT_TALK_VOICE;
    if (talkProviderForVoice(chosen) !== next) void choose(defaultForProvider);
  };
  const options: readonly TalkVoice[] = provider === "xai" ? GROK_TALK_VOICES : TALK_VOICES;
  const providerOptionClass =
    "inline-flex min-h-[36px] coarse:min-h-[44px] cursor-pointer items-center rounded-[9px] px-3.5 text-sm font-semibold text-muted-text has-[:checked]:bg-accent-soft has-[:checked]:text-brand has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-brand has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-55";
  return (
    <section className="voice-picker" aria-labelledby={`${group}-title`}>
      <h3 id={`${group}-title`} className="mb-1">
        Voice for live Talk
      </h3>
      <p className="muted mb-3.5">
        How {name} sounds when you talk with it out loud. Choosing a voice saves it for everyone in
        the household.
      </p>
      <div
        className="voice-providers mb-3 inline-flex gap-1 rounded-xl border border-line bg-raised p-[3px]"
        role="radiogroup"
        aria-label="Voice provider"
      >
        <label className={providerOptionClass}>
          <input
            className="sr-only"
            type="radio"
            name={`${group}-provider`}
            value="openai"
            checked={provider === "openai"}
            disabled={!!saving}
            onChange={() => switchProvider("openai")}
          />
          OpenAI Realtime
        </label>
        <label className={providerOptionClass}>
          <input
            className="sr-only"
            type="radio"
            name={`${group}-provider`}
            value="xai"
            checked={provider === "xai"}
            disabled={!!saving}
            onChange={() => switchProvider("xai")}
          />
          Grok Voice
        </label>
      </div>
      {liveVoice && !liveVoice.supported && (
        <p className="capability-note">Live Talk isn't available yet. {liveVoice.reason}</p>
      )}
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      <div
        className="voice-options grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2 max-[420px]:grid-cols-1"
        role="radiogroup"
        aria-labelledby={`${group}-title`}
      >
        {options.map((option) => {
          const selected = chosen === option,
            playing = preview.playing === option,
            isGrok = isGrokTalkVoice(option),
            isDefault = isGrok ? option === DEFAULT_GROK_TALK_VOICE : option === DEFAULT_TALK_VOICE;
          return (
            <div
              key={option}
              className={cn(
                "voice-option flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 rounded-[14px] border border-line bg-raised py-0.5 pr-1 pl-3 transition-[background-color,border-color] duration-140 ease-out",
                selected && "border-brand bg-accent-soft",
              )}
              data-selected={selected || undefined}
            >
              <label className="m-0 flex min-h-[44px] min-w-0 flex-1 cursor-pointer flex-row items-center gap-2.5 text-[0.9375rem]">
                <input
                  type="radio"
                  className="m-0 h-[18px] w-[18px] shrink-0 accent-brand"
                  name={`${group}-voice`}
                  value={option}
                  checked={selected}
                  disabled={!!saving}
                  onChange={() => void choose(option)}
                />
                <span className="voice-name font-semibold">{title(option)}</span>
                {isGrok && (
                  <span className="voice-tag text-xs text-muted-text">{grokHints[option]}</span>
                )}
                {isDefault && <span className="voice-tag text-xs text-muted-text">Default</span>}
                {saving === option && (
                  <span className="voice-tag text-xs text-muted-text" role="status">
                    Saving…
                  </span>
                )}
              </label>
              <button
                type="button"
                className={cn(
                  "voice-preview grid h-[44px] w-[44px] place-items-center rounded-full border-0 p-0 text-brand aria-pressed:bg-accent-soft",
                  selected && "hover:enabled:bg-surface",
                )}
                aria-pressed={playing}
                aria-label={
                  playing ? `Stop ${title(option)} sample` : `Play ${title(option)} sample`
                }
                onClick={() => preview.toggle(option)}
              >
                <Icon name={playing ? "stop" : "play"} size={14} />
              </button>
              {preview.failed === option && (
                <p
                  className="voice-failed m-0 mb-1.5 basis-full text-[0.8125rem] text-danger"
                  role="alert"
                >
                  This sample could not play.
                </p>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
