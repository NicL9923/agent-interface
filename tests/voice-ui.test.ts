// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import type { AnyMock } from "./helpers/mock-of";
import { VoiceControls } from "../src/components/VoiceControls.js";
import { createDictation } from "../src/components/dictation";
import { STOP_SPEECH } from "../src/shared/voice.js";
import type { VoiceState } from "../src/shared/voice.js";
import { mountRoot, typeInto, stubNativeDialogs } from "./ui-harness";
import { BrainDumpDialog } from "../src/components/BrainDumpDialog";
import { hasUnsyncedContent, forgetAccountContent } from "../src/app/storage";
const requestApi = vi.hoisted(() => vi.fn());
vi.mock("../src/client-api.js", async () =>
  (await import("./helpers/request-mock")).withRequest({ api: requestApi }),
);
let container: HTMLDivElement, root: Root;
let transcript: ReturnType<typeof vi.fn<(text: string) => void>>,
  state: ReturnType<typeof vi.fn<(state: VoiceState) => void>>;
let stopped: ReturnType<typeof vi.fn>, getUserMedia: AnyMock;
const recorders: FakeRecorder[] = [];
class FakeRecorder {
  state = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  onerror?: () => void;
  static isTypeSupported(mime: string) {
    return mime.startsWith("audio/webm");
  }
  constructor() {
    recorders.push(this);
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
const players: FakeAudio[] = [];
class FakeAudio {
  onplaying: (() => void) | null = null;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  pause = vi.fn();
  removeAttribute = vi.fn();
  play = vi.fn(async () => {
    this.onplaying?.();
  });
  constructor(public url: string) {
    players.push(this);
  }
}
beforeEach(() => {
  requestApi.mockReset();
  recorders.length = 0;
  players.length = 0;
  stopped = vi.fn();
  getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopped }] }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("Audio", FakeAudio);
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: vi.fn(() => "blob:voice-fixture"),
  });
  Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      blob: async () => new Blob(["spoken reply"], { type: "audio/mpeg" }),
    })),
  );
  ({ container, root } = mountRoot());
  transcript = vi.fn();
  state = vi.fn();
});
async function render(disabled = false) {
  await act(async () =>
    root.render(
      createElement(VoiceControls, {
        botId: "ranch",
        onTranscript: transcript,
        onStateChange: state,
        disabled,
      }),
    ),
  );
}
async function click(label: string) {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
    button.textContent?.startsWith(label),
  )!;
  expect(button).toBeTruthy();
  await act(async () => button.click());
}
it("protects Brain dump notes through dictation failure, retry and the owning account's sign-out", async () => {
  stubNativeDialogs();
  const onClose = vi.fn();
  await act(async () =>
    root.render(
      createElement(BrainDumpDialog, {
        userId: "one",
        main: {
          id: "ranch",
          name: "Sage",
          ownerId: "one",
          shared: false,
          model: "m",
          activity: "idle",
        },
        voiceSupported: true,
        onClose,
        onSubmitted: vi.fn(),
      }),
    ),
  );
  const field = container.querySelector("textarea")!;
  await typeInto(field, "Call the vet");
  expect(hasUnsyncedContent("one")).toBe(true);
  expect(hasUnsyncedContent("two")).toBe(false);
  const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  const close = container.querySelector<HTMLButtonElement>('[aria-label="Close brain dump"]')!;
  await click("Record voice");
  expect(close.disabled).toBe(true);
  expect(submit.disabled).toBe(true);
  requestApi.mockRejectedValueOnce(new Error("Offline"));
  await click("Stop recording");
  expect(submit.disabled).toBe(true);
  expect(field.value).toBe("Call the vet");
  requestApi.mockResolvedValueOnce({ text: "Check the gate" });
  await click("Retry transcription");
  expect(submit.disabled).toBe(false);
  expect(close.disabled).toBe(false);
  expect(field.value).toBe("Call the vet\n\nCheck the gate");
  forgetAccountContent("two");
  expect(hasUnsyncedContent("one")).toBe(true);
  forgetAccountContent("one");
  expect(hasUnsyncedContent("one")).toBe(false);
});

it("records only after a gesture, stops the microphone and adds a transcript for review", async () => {
  requestApi.mockResolvedValue({ text: "Pick up milk" });
  await render();
  expect(getUserMedia).not.toHaveBeenCalled();
  await click("Record voice");
  expect(state).toHaveBeenLastCalledWith("recording");
  expect(transcript).not.toHaveBeenCalled();
  await click("Stop recording");
  expect(stopped).toHaveBeenCalled();
  expect(requestApi).toHaveBeenCalledWith(
    "/bots/ranch/voice/transcribe",
    expect.objectContaining({ method: "POST", body: expect.any(FormData) }),
  );
  expect(transcript).toHaveBeenCalledExactlyOnceWith("Pick up milk");
  expect(container.textContent).toContain("Review it before sending");
  expect(state).toHaveBeenLastCalledWith("idle");
});
it("keeps a failed recording for explicit retry while preserving existing draft input", async () => {
  requestApi
    .mockRejectedValueOnce(new Error("Provider unavailable"))
    .mockResolvedValueOnce({ text: "Retry words" });
  await render();
  await click("Record voice");
  await click("Stop recording");
  expect(transcript).not.toHaveBeenCalled();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "recording is kept here for retry",
  );
  await click("Retry transcription");
  expect(transcript).toHaveBeenCalledExactlyOnceWith("Retry words");
  expect(requestApi).toHaveBeenCalledTimes(2);
});
it("canceling recording discards captured audio without a provider call", async () => {
  await render();
  await click("Record voice");
  await click("Cancel voice");
  expect(stopped).toHaveBeenCalled();
  expect(requestApi).not.toHaveBeenCalled();
  expect(transcript).not.toHaveBeenCalled();
  expect(state).toHaveBeenLastCalledWith("idle");
});
it("handles microphone denial and releases a late permission result after cancel", async () => {
  getUserMedia.mockRejectedValueOnce(new DOMException("Denied", "NotAllowedError"));
  await render();
  await click("Record voice");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("permission was denied");
  let resolve!: (value: { getTracks(): { stop: typeof stopped }[] }) => void;
  getUserMedia.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await click("Record voice");
  await click("Cancel voice");
  await act(async () => {
    resolve({ getTracks: () => [{ stop: stopped }] });
  });
  expect(recorders).toHaveLength(0);
  expect(stopped).toHaveBeenCalledOnce();
  expect(state).toHaveBeenLastCalledWith("idle");
});
it("reports silence without changing the draft, and explains unsupported recording", async () => {
  requestApi.mockResolvedValue({ text: "" });
  await render();
  await click("Record voice");
  await click("Stop recording");
  expect(container.textContent).toContain("No speech detected");
  expect(transcript).not.toHaveBeenCalled();
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: undefined });
  await render();
  expect(container.textContent).not.toContain("unavailable in this browser");
  await click("Record voice");
  expect(container.textContent).toContain("Recording needs a browser with microphone support");
  expect(transcript).not.toHaveBeenCalled();
});
it("stops any reply being read aloud when recording starts, so it never reaches the recording", async () => {
  const stopSpeech = vi.fn();
  window.addEventListener(STOP_SPEECH, stopSpeech);
  await render();
  await click("Record voice");
  window.removeEventListener(STOP_SPEECH, stopSpeech);
  expect(stopSpeech).toHaveBeenCalledOnce();
});
it("has no listen control: replies carry their own", async () => {
  await render();
  expect(container.querySelector('[aria-label="Listen to reply"]')).toBeNull();
});
it("aborts a pending transcription when controls become unavailable and ignores its result", async () => {
  let resolve!: (value: { text: string }) => void;
  requestApi.mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await render();
  await click("Record voice");
  await click("Stop recording");
  const signal = requestApi.mock.calls[0]![1].signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  await render(true);
  expect(signal.aborted).toBe(true);
  await act(async () => {
    resolve({ text: "Late transcript" });
  });
  expect(transcript).not.toHaveBeenCalled();
});

it("keeps the elsewhere dictation status text steady across elapsed seconds and leaves the Stop button outside it", async () => {
  vi.useFakeTimers();
  const dictation = createDictation();
  try {
    await act(async () => {
      await dictation.start("ranch", { name: "Ranch" });
    });
    await act(async () => {
      root.render(
        createElement(VoiceControls, {
          botId: "kitchen",
          dictation,
        }),
      );
    });
    const status = container.querySelector('[role="status"]')!;
    expect(status).not.toBeNull();
    expect(status.textContent).toBe("Dictating for Ranch");
    expect(status.querySelector("button")).toBeNull();
    const stopButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Stop dictating for Ranch"]',
    );
    expect(stopButton).not.toBeNull();
    expect(status.contains(stopButton)).toBe(false);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(status.textContent).toBe("Dictating for Ranch");
    expect(status.querySelector("button")).toBeNull();
    expect(
      container.querySelector('.voice-elsewhere [aria-hidden="true"]:not(.rounded-full)')
        ?.textContent,
    ).toContain("5s");
  } finally {
    await act(async () => {
      dictation.dispose();
    });
    vi.useRealTimers();
  }
});
