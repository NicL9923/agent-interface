// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../src/App";
import { clearResponseCache } from "../../src/client-api";
import { defaultPreferences, type Bootstrap, type Conversation } from "../../src/shared/types";
import { FakeEventSource } from "../fake-event-source";
import { typeInto, advance, mountRoot, stubMatchMedia, type Mount } from "../ui-harness";

// Dictation is bound to the chat it began in: opening another chat neither stops the recording nor
// sends its transcript anywhere else.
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

describe("dictation across a chat switch in the app", () => {
  const NOW = Date.UTC(2026, 10, 10, 15);
  const bootstrap: Bootstrap = {
    user: { id: "one", name: "One", email: "one@example.test" },
    household: [],
    preferences: { ...defaultPreferences, startPage: "assistant", defaultBotId: "ranch" },
    bots: [
      { id: "ranch", name: "Ranch hand", shared: true, model: "test", activity: "idle" },
      { id: "kitchen", name: "Kitchen", shared: true, model: "test", activity: "idle" },
    ],
    capabilities: Object.fromEntries(
      [
        "chat",
        "steering",
        "approvals",
        "uploads",
        "generatedFiles",
        "botConfiguration",
        "tools",
        "skills",
        "routines",
        "durableEvents",
        "idempotency",
        "stop",
      ].map((key) => [key, { supported: true }]),
    ) as Bootstrap["capabilities"],
    connection: { connected: true },
    csrfToken: "csrf",
  };
  let saves: { bot: string; text: string }[];
  let transcribed: string[];
  let failTranscript: () => void;
  let finishTranscript: (text: string) => void;
  const respond = (body: unknown) =>
    new Response(JSON.stringify(body), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    clearResponseCache();
    FakeEventSource.reset();
    vi.stubGlobal("EventSource", FakeEventSource);
    stubMatchMedia(false);
    saves = [];
    transcribed = [];
    const conversation = (botId: string): Conversation => ({
      botId,
      messages: [],
      files: [],
      activity: { state: "idle" },
      version: `boot:0:1`,
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const url = new URL(input, location.origin);
        const call = `${init.method ?? "GET"} ${url.pathname.replace(/^\/api/, "")}`;
        if (call === "GET /bootstrap") return respond(bootstrap);
        const read = /^GET \/bots\/(\w+)\/conversation$/.exec(call);
        if (read) return respond(conversation(read[1]!));
        const saved = /^PUT \/bots\/(\w+)\/draft$/.exec(call);
        if (saved) {
          const body = JSON.parse(init.body as string) as { text: string };
          saves.push({ bot: saved[1]!, text: body.text });
          return respond({ text: body.text, attachments: [], revision: saves.length + 1 });
        }
        const voice = /^POST \/bots\/(\w+)\/voice\/transcribe$/.exec(call);
        if (voice) {
          transcribed.push(voice[1]!);
          return new Promise<Response>((resolve) => {
            failTranscript = () =>
              resolve(new Response(JSON.stringify({ error: "Try again" }), { status: 422 }));
            finishTranscript = (text) => resolve(respond({ text }));
          });
        }
        if (/^GET \/bots\/\w+\/draft$/.test(call))
          return respond({ text: "", attachments: [], revision: 1 });
        if (/^GET \/bots\/\w+\/routine-runs$/.test(call))
          return respond({ runs: [], unavailable: [] });
        if (/^PUT \/(bots\/[^/]+\/(presence|read-position)|devices\/activity)$/.test(call))
          return respond({});
        const empty: Record<string, unknown> = {
          "GET /auth/config": { localDevAuth: true },
          "GET /groups": { supported: false, canSend: false, rooms: [], reason: "Not here." },
          "GET /usage/accounts": { accounts: [], unavailableBots: [] },
          "GET /mac/devices": { available: false, reason: "Not here.", devices: [] },
        };
        if (call in empty) return respond(empty[call]);
        throw new TypeError(`Unexpected request ${call}`);
      }),
    );
  });
  // tests/setup-ui.ts unmounts React, flushes one frame, and restores real timers in afterEach.
  const composer = () => mount.container.querySelector<HTMLTextAreaElement>("textarea#message")!;
  const openChat = async (name: string) => {
    const row = [...mount.container.querySelectorAll<HTMLButtonElement>(".bot-row")].find(
      (button) => button.textContent?.startsWith(name),
    )!;
    await act(async () => row.click());
    await advance(0);
  };

  it("keeps the microphone reachable on the phone home screen and holds Send through transcription", async () => {
    stubMatchMedia(true);
    history.replaceState(null, "", "/?bot=ranch");
    await act(async () => mount.root.render(createElement(App)));
    await advance(0);
    await typeInto(composer(), "Please get");
    await press("Record voice");
    expect(buttonNamed("Send message")!.disabled).toBe(true);
    await act(async () => {
      composer().dispatchEvent(
        new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }),
      );
      composer().form!.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true }));
    });
    expect(FakeRecorder.made[0]!.state).toBe("recording");
    await press("Back to assistants");
    await advance(0);
    const home = mount.container.querySelector("#assistant-navigation")!;
    expect(home.textContent).toContain("Dictating for Ranch hand");
    await press("Stop and review");
    expect(transcribed).toEqual(["ranch"]);
    expect(buttonNamed("Send message")!.disabled).toBe(true);
    await act(async () => finishTranscript("the feed"));
    expect(composer().value).toContain("Please get");
    expect(composer().value).toContain("the feed");
    expect(buttonNamed("Send message")!.disabled).toBe(false);
  });

  it("waits for a kept recording to be retried or discarded and allows sending in other chats", async () => {
    history.replaceState(null, "", "/?bot=ranch");
    await act(async () => mount.root.render(createElement(App)));
    await advance(0);
    await typeInto(composer(), "First half");
    await press("Record voice");
    await press("Stop recording");
    await act(async () => failTranscript());
    expect(buttonNamed("Retry transcription")).toBeTruthy();
    expect(buttonNamed("Send message")!.disabled).toBe(true);
    expect(buttonNamed("Record voice")!.disabled).toBe(true);
    await openChat("Kitchen");
    await typeInto(composer(), "Other draft");
    expect(buttonNamed("Send message")!.disabled).toBe(false);
    await openChat("Ranch hand");
    expect(buttonNamed("Send message")!.disabled).toBe(true);
    await press("Discard recording");
    expect(buttonNamed("Send message")!.disabled).toBe(false);
    expect(composer().value).toBe("First half");
  });

  it("keeps recording in Ranch hand while Kitchen is open, and adds the transcript to Ranch hand's draft", async () => {
    history.replaceState(null, "", "/?bot=ranch");
    await act(async () => mount.root.render(createElement(App)));
    await advance(0);
    expect(composer().disabled).toBe(false);

    await press("Record voice");
    expect(buttonNamed("Stop recording · 0s")).toBeTruthy();
    const recorder = FakeRecorder.made[0]!;

    await openChat("Kitchen");
    expect(mount.container.querySelector("label[for=message]")?.textContent).toContain("Kitchen");
    // Still recording, with the microphone open, and Kitchen says which chat is.
    expect(recorder.state).toBe("recording");
    expect(micStopped).not.toHaveBeenCalled();
    expect(mount.container.querySelector(".voice-elsewhere")?.textContent).toContain(
      "Dictating for Ranch hand",
    );
    expect(buttonNamed("Record voice")!.disabled).toBe(true);

    await press("Stop dictating for Ranch hand");
    expect(micStopped).toHaveBeenCalled();
    expect(transcribed).toEqual(["ranch"]);
    expect(mount.container.querySelector(".voice-elsewhere")?.textContent).toContain(
      "Transcribing for Ranch hand",
    );
    await act(async () => finishTranscript("Pick up the feed order"));
    await advance(400);
    // Kitchen's draft is untouched; Ranch hand's was saved with the words.
    expect(composer().value).toBe("");
    expect(saves).toEqual([{ bot: "ranch", text: "Pick up the feed order" }]);
    expect(mount.container.querySelector(".voice-elsewhere")).toBeNull();

    await openChat("Ranch hand");
    expect(composer().value).toBe("Pick up the feed order");
    expect(mount.container.textContent).toContain("Added to your draft");
  });

  it("holds a phone recording started offline through reconnect until an explicit retry", async () => {
    stubMatchMedia(true);
    history.replaceState(null, "", "/?bot=ranch");
    await mount.render(createElement(App));
    await advance(0);
    await typeInto(composer(), "Existing draft");
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(buttonNamed("Record voice")!.disabled).toBe(false);
    await press("Record voice");
    await press("Back to assistants");
    await advance(0);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await press("Stop and review");
    await advance(0);
    expect(transcribed).toEqual([]);
    expect(buttonNamed("Retry transcription")!.disabled).toBe(false);
    expect(buttonNamed("Send message")!.disabled).toBe(true);
    await press("Retry transcription");
    expect(transcribed).toEqual(["ranch"]);
    await act(async () => finishTranscript("new words"));
    expect(composer().value).toContain("Existing draft");
    expect(composer().value).toContain("new words");
  });

  it("reads live offline state from the app when stopping cross-chat dictation after VoiceControls unmounts", async () => {
    stubMatchMedia(true);
    history.replaceState(null, "", "/?bot=ranch");
    await act(async () => mount.root.render(createElement(App)));
    await advance(0);

    await press("Record voice");
    await press("Back to assistants");
    await advance(0);

    // Going offline on the phone home screen happens after Ranch hand's VoiceControls unmounted.
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    await press("Stop and review");
    await advance(0);

    expect(transcribed).toEqual([]);
    expect(buttonNamed("Retry transcription")).toBeTruthy();
    expect(mount.container.querySelector('[role="alert"]')?.textContent).toContain(
      "Connection unavailable",
    );

    // Returning online clears the live connection-lost flag so retry succeeds.
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await press("Retry transcription");
    expect(transcribed).toEqual(["ranch"]);
    await act(async () => finishTranscript("Back online words"));
    expect(composer().value).toBe("Back online words");
  });
});
