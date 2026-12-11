// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDictation, type Dictation } from "../src/components/dictation";
import { VoiceControls } from "../src/components/VoiceControls";
import { mountRoot, type Mount } from "./ui-harness";

// The app's dictation outlives one chat's voice controls, which are keyed by chat and remount on a
// switch, as in the composer. Transcription goes through the mocked api call.
const transcribe = vi.hoisted(() => vi.fn());
vi.mock("../src/client-api.js", async (original) => ({
  ...(await original<typeof import("../src/client-api.js")>()),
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
