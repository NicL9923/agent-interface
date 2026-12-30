// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDictation, type Dictation } from "../../src/components/dictation";
import { OfflineDictationSetup, VoiceControls } from "../../src/components/VoiceControls";
import { mountRoot, type Mount } from "../ui-harness";

// The app's dictation outlives one chat's voice controls, which are keyed by chat and remount on a
// switch, as in the composer. Transcription goes through the mocked api call.
const transcribe = vi.hoisted(() => vi.fn());
vi.mock("../../src/client-api.js", async (original) => ({
  ...(await original<typeof import("../../src/client-api.js")>()),
  api: (...args: unknown[]) => transcribe(...args),
}));
class FakeRecorder {
  static made: FakeRecorder[] = [];
  state = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  onerror?: () => void;
  static isTypeSupported(mime: string) {
    return mime.startsWith("audio/webm");
  }
  constructor() {
    FakeRecorder.made.push(this);
  }
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["recorded words"], { type: this.mimeType }) });
    this.onstop?.();
  }
}
let micStopped: ReturnType<typeof vi.fn>;
let mount: Mount;
beforeEach(() => {
  FakeRecorder.made = [];
  micStopped = vi.fn();
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: micStopped }] })) },
  });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  mount = mountRoot();
});
afterEach(() => {
  vi.unstubAllGlobals();
});
const buttonNamed = (label: string) =>
  [...mount.container.querySelectorAll<HTMLButtonElement>("button")].find(
    (button) =>
      button.getAttribute("aria-label") === label || button.textContent?.trim().startsWith(label),
  );
const press = async (label: string) => {
  const button = buttonNamed(label);
  expect(button, label).toBeTruthy();
  await act(async () => button!.click());
};

describe("the dictation store behind the voice controls", () => {
  let dictation: Dictation;
  let delivered: [string, string][];
  let deliver: (botId: string, text: string) => boolean;
  beforeEach(() => {
    transcribe.mockReset();
    delivered = [];
    deliver = (botId, text) => {
      delivered.push([botId, text]);
      return true;
    };
    dictation = createDictation();
    dictation.configure({ deliver: (botId, text) => deliver(botId, text) });
  });
  const controls = (botId: string, name: string, disabled = false) =>
    mount.render(createElement(VoiceControls, { key: botId, botId, name, dictation, disabled }));
  const recordInRanchThenOpenKitchen = async () => {
    await controls("ranch", "Ranch hand");
    await press("Record voice");
    await controls("kitchen", "Kitchen");
  };

  describe("offline dictation", () => {
    const available = vi.fn<() => Promise<string>>();
    const start = vi.fn();
    const stop = vi.fn();
    const abort = vi.fn();
    let offline: boolean;
    class LocalSpeech {
      static available = available;
      processLocally = false;
      lang = "";
      continuous = false;
      start = start;
      stop = stop;
      abort = abort;
      onresult!: (event: { results: { isFinal: boolean; 0: { transcript: string } }[] }) => void;
      onend!: () => void;
      onerror!: () => void;
      static latest: LocalSpeech;
      constructor() {
        LocalSpeech.latest = this;
      }
    }
    const final = (transcript: string) => ({ isFinal: true, 0: { transcript } });
    beforeEach(() => {
      offline = true;
      dictation.configure({ connectionLost: () => offline });
      available.mockReset().mockResolvedValue("available");
      start.mockReset();
      stop.mockReset();
      abort.mockReset();
      vi.stubGlobal("SpeechRecognition", LocalSpeech);
    });

    it("unlocks a masked language pack only on request, then dictates without uploading", async () => {
      available.mockResolvedValue("downloadable");
      const microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia");
      const install = vi.fn(async () => {
        available.mockResolvedValue("available");
        return true;
      });
      vi.stubGlobal(
        "SpeechRecognition",
        class extends LocalSpeech {
          static install = install;
        },
      );
      await mount.render(createElement(OfflineDictationSetup));
      expect(install).not.toHaveBeenCalled();
      await press("Set up offline dictation");
      expect(install).toHaveBeenCalledWith({
        langs: [navigator.language],
        processLocally: true,
        quality: "dictation",
      });
      expect(mount.container.textContent).toContain("ready");
      expect(microphone).not.toHaveBeenCalled();
      await controls("ranch", "Ranch hand");
      await press("Record voice");
      await press("Stop recording");
      await act(async () => {
        LocalSpeech.latest.onresult({ results: [final("Howdy")] });
        LocalSpeech.latest.onend();
      });
      expect(delivered).toEqual([["ranch", "Howdy"]]);
      expect(transcribe).not.toHaveBeenCalled();
    });
    it("keeps setup retryable if the browser declines or masks the pack", async () => {
      available.mockResolvedValue("downloadable");
      const install = vi.fn().mockRejectedValueOnce(new Error("Denied")).mockResolvedValue(true);
      vi.stubGlobal(
        "SpeechRecognition",
        class extends LocalSpeech {
          static install = install;
        },
      );
      await mount.render(createElement(OfflineDictationSetup));
      await press("Set up offline dictation");
      expect(mount.container.textContent).toContain("Try again");
      await press("Set up offline dictation");
      expect(mount.container.textContent).toContain("Try again");
      expect(install).toHaveBeenCalledTimes(2);
      expect(start).not.toHaveBeenCalled();
    });

    it("uses only the installed local language and delivers cumulative finals once to the original draft", async () => {
      vi.stubGlobal("SpeechRecognition", undefined);
      vi.stubGlobal("webkitSpeechRecognition", LocalSpeech);
      await recordInRanchThenOpenKitchen();
      expect(available).toHaveBeenCalledWith({
        langs: [navigator.language],
        processLocally: true,
        quality: "dictation",
      });
      expect(LocalSpeech.latest).toMatchObject({
        lang: navigator.language,
        processLocally: true,
        continuous: true,
      });
      expect(start).toHaveBeenCalledWith({ stop: micStopped });
      LocalSpeech.latest.onresult({
        results: [final("Bring"), { ...final("interim"), isFinal: false }],
      });
      await press("Stop dictating for Ranch hand");
      expect(stop).toHaveBeenCalledOnce();
      expect(micStopped).toHaveBeenCalledOnce();
      expect(delivered).toEqual([]);
      offline = false;
      await act(async () => {
        LocalSpeech.latest.onresult({ results: [final("Bring"), final(" hay ")] });
        LocalSpeech.latest.onend();
      });
      expect(delivered).toEqual([["ranch", "Bring hay"]]);
      expect(dictation.slot("ranch").recording).toBeNull();
      expect(transcribe).not.toHaveBeenCalled();
    });

    it.each(["downloadable", "downloading", "unavailable", "denied", "legacy", "no query"])(
      "keeps audio for explicit retry without starting recognition when the pack or API is %s",
      async (status) => {
        if (status === "legacy") {
          vi.stubGlobal(
            "SpeechRecognition",
            class {
              static available = available;
              start = start;
            },
          );
        } else if (status === "no query") {
          vi.stubGlobal(
            "SpeechRecognition",
            class {
              processLocally = false;
              start = start;
            },
          );
        } else if (status === "denied") available.mockRejectedValueOnce(new Error("Denied"));
        else available.mockResolvedValueOnce(status);
        await mount.render(
          createElement(VoiceControls, { botId: "ranch", dictation, connectionLost: true }),
        );
        await press("Record voice");
        await press("Stop recording");
        expect(start).not.toHaveBeenCalled();
        expect(transcribe).not.toHaveBeenCalled();
        expect(delivered).toEqual([]);
        expect(buttonNamed("Retry transcription")!.disabled).toBe(true);
        expect(dictation.slot("ranch").recording?.size).toBeGreaterThan(0);
        await press("Discard recording");
        expect(dictation.slot("ranch").recording).toBeNull();
      },
    );

    it.each(["error", "early end", "silence", "timeout", "start failure"])(
      "retains the whole recording after %s even if reconnected",
      async (failure) => {
        vi.useFakeTimers();
        if (failure === "start failure")
          start.mockImplementationOnce(() => {
            throw new Error("Denied");
          });
        await dictation.start("ranch");
        if (failure !== "silence") LocalSpeech.latest.onresult({ results: [final("partial")] });
        if (failure === "early end") LocalSpeech.latest.onend();
        dictation.stop();
        offline = false;
        if (failure === "error") LocalSpeech.latest.onerror();
        if (failure === "timeout") await vi.advanceTimersByTimeAsync(6000);
        else LocalSpeech.latest.onend();
        await Promise.resolve();
        expect(delivered).toEqual([]);
        expect(transcribe).not.toHaveBeenCalled();
        expect(dictation.slot("ranch").state).toBe("idle");
        expect(dictation.slot("ranch").recording?.size).toBeGreaterThan(0);
        transcribe.mockResolvedValueOnce({ text: "Full recording" });
        dictation.retry("ranch");
        await Promise.resolve();
        expect(delivered).toEqual([["ranch", "Full recording"]]);
      },
    );

    it("aborts the recognizer on cancellation and rejects late results across accounts", async () => {
      await dictation.start("ranch");
      dictation.cancel("ranch");
      expect(abort).toHaveBeenCalledOnce();
      expect(dictation.slot("ranch").recording).toBeNull();
      await dictation.start("ranch");
      dictation.stop();
      expect(dictation.slot("ranch").state).toBe("transcribing");
      dictation.dispose();
      expect(abort).toHaveBeenCalledTimes(2);
      LocalSpeech.latest.onresult({ results: [final("Old account")] });
      LocalSpeech.latest.onend();
      await Promise.resolve();
      expect(delivered).toEqual([]);
      expect(dictation.slot("ranch").recording).toBeNull();
      expect(transcribe).not.toHaveBeenCalled();
    });

    it("releases the microphone and ignores a late language check after cancellation", async () => {
      let resolve!: (status: string) => void;
      available.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const pending = dictation.start("ranch");
      await Promise.resolve();
      dictation.cancel("ranch");
      resolve("available");
      await pending;
      expect(micStopped).toHaveBeenCalledOnce();
      expect(start).not.toHaveBeenCalled();
      expect(FakeRecorder.made).toEqual([]);
    });

    it("uses local recognition when the connection drops while waiting for the microphone", async () => {
      offline = false;
      const pending = dictation.start("ranch");
      offline = true;
      await pending;
      offline = false;
      dictation.stop();
      expect(transcribe).not.toHaveBeenCalled();
      LocalSpeech.latest.onresult({ results: [final("Offline capture")] });
      LocalSpeech.latest.onend();
      await Promise.resolve();
      expect(delivered).toEqual([["ranch", "Offline capture"]]);
    });

    it("requires retry if the connection returns between Stop and the final recorder event", async () => {
      offline = false;
      await dictation.start("ranch");
      const recorder = FakeRecorder.made[0]!;
      const finish = recorder.onstop!;
      delete recorder.onstop;
      offline = true;
      dictation.stop();
      offline = false;
      finish();
      await Promise.resolve();
      expect(transcribe).not.toHaveBeenCalled();
      expect(dictation.slot("ranch").recording?.size).toBeGreaterThan(0);
    });

    it("keeps online dictation on the existing server path", async () => {
      offline = false;
      transcribe.mockResolvedValueOnce({ text: "Online" });
      await dictation.start("ranch");
      dictation.stop();
      await Promise.resolve();
      expect(available).not.toHaveBeenCalled();
      expect(delivered).toEqual([["ranch", "Online"]]);
    });
  });

  it("keeps a failed transcription with its chat, for a retry there once the person returns", async () => {
    transcribe.mockRejectedValueOnce(new Error("Provider unavailable"));
    await recordInRanchThenOpenKitchen();
    await press("Stop dictating for Ranch hand");
    // Kitchen shows nothing of Ranch hand's failure.
    expect(mount.container.querySelector('[role="alert"]')).toBeNull();
    expect(delivered).toEqual([]);
    await controls("ranch", "Ranch hand");
    expect(mount.container.querySelector('[role="alert"]')?.textContent).toContain(
      "recording is kept here for retry",
    );
    transcribe.mockResolvedValueOnce({ text: "Retry words" });
    await press("Retry transcription");
    expect(delivered).toEqual([["ranch", "Retry words"]]);
    expect(transcribe).toHaveBeenLastCalledWith(
      "/bots/ranch/voice/transcribe",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("keeps the recording for a retry when its draft cannot take the transcript", async () => {
    deliver = () => false;
    transcribe.mockResolvedValue({ text: "Lost words" });
    await recordInRanchThenOpenKitchen();
    await press("Stop dictating for Ranch hand");
    await controls("ranch", "Ranch hand");
    expect(mount.container.querySelector('[role="alert"]')?.textContent).toContain(
      "could not be added to this draft",
    );
    expect(buttonNamed("Retry transcription")).toBeTruthy();
    deliver = (botId, text) => {
      delivered.push([botId, text]);
      return true;
    };
    await press("Retry transcription");
    expect(delivered).toEqual([["ranch", "Lost words"]]);
    expect(buttonNamed("Retry transcription")).toBeUndefined();
  });

  it("cancels only for the chat whose controls became unavailable", async () => {
    await recordInRanchThenOpenKitchen();
    // Kitchen's draft is still loading: its controls are unavailable, Ranch hand's recording is not.
    await controls("kitchen", "Kitchen", true);
    expect(FakeRecorder.made[0]!.state).toBe("recording");
    await controls("ranch", "Ranch hand", true);
    expect(micStopped).toHaveBeenCalled();
    expect(dictation.active()).toBeNull();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("cancels from the chat it began in, and the other chat's indicator goes away", async () => {
    await recordInRanchThenOpenKitchen();
    expect(mount.container.querySelector(".voice-elsewhere")).not.toBeNull();
    await act(async () => dictation.cancel("kitchen"));
    expect(FakeRecorder.made[0]!.state).toBe("recording");
    await act(async () => dictation.cancel("ranch"));
    expect(mount.container.querySelector(".voice-elsewhere")).toBeNull();
    expect(buttonNamed("Record voice")!.disabled).toBe(false);
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("ends the recording and forgets every chat's leftovers when disposed, as on an account change", async () => {
    await recordInRanchThenOpenKitchen();
    await act(async () => dictation.dispose());
    expect(micStopped).toHaveBeenCalled();
    expect(dictation.active()).toBeNull();
    expect(dictation.slot("ranch").state).toBe("idle");
    expect(transcribe).not.toHaveBeenCalled();
  });

  it("ends a recording with controls that keep their own dictation when they move to another chat", async () => {
    await mount.render(createElement(VoiceControls, { botId: "ranch", onTranscript: vi.fn() }));
    await press("Record voice");
    await mount.render(createElement(VoiceControls, { botId: "kitchen", onTranscript: vi.fn() }));
    expect(micStopped).toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  });
});
