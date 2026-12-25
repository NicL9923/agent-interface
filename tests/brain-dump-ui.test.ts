// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../src/client-api";
import { BrainDumpDialog } from "../src/components/BrainDumpDialog";
import { forgetAccountContent, hasUnsyncedContent } from "../src/app/storage";
import type { Bot } from "../src/shared/types";
import { click, mountRoot, stubImmediateFrames, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);

let root: Root;
let container: HTMLDivElement;

class FakeRecorder {
  state = "inactive";
  mimeType = "audio/webm;codecs=opus";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  onerror?: () => void;
  static isTypeSupported(mime: string) {
    return mime.startsWith("audio/webm");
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

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  const stopped = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: stopped }] }));
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  stubImmediateFrames();
  ({ container, root } = mountRoot());
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

const mainBot: Bot = {
  id: "sage",
  name: "Sage",
  shared: false,
  ownerId: "one",
  model: "m",
  activity: "idle",
};

it("sends a structured brain dump prompt from BrainDumpDialog", async () => {
  vi.mocked(write).mockImplementation(async (_, body) => ({
    status: "accepted",
    requestId: (body as { requestId: string }).requestId,
  }));
  const onSubmitted = vi.fn();
  await render(
    createElement(BrainDumpDialog, {
      userId: "one",
      main: mainBot,
      voiceSupported: false,
      onClose: vi.fn(),
      onSubmitted,
    }),
  );
  const textarea = container.querySelector("textarea")!;
  await typeInto(textarea, "Book flights and email Sarah");
  await click("Triage with Sage");
  expect(write).toHaveBeenCalledWith(
    "/bots/sage/messages",
    expect.objectContaining({
      text: expect.stringContaining("[Brain dump triage]"),
    }),
  );
  expect(onSubmitted).toHaveBeenCalledWith("sage");
});

it("checks the same Brain dump receipt after reopening without asking twice", async () => {
  const onSubmitted = vi.fn();
  const capture = () =>
    render(
      createElement(BrainDumpDialog, {
        main: mainBot,
        userId: "one",
        voiceSupported: false,
        onSubmitted,
        onClose: vi.fn(),
      }),
    );
  await capture();
  await typeInto(container.querySelector("textarea")!, "Check the gate");
  vi.mocked(write).mockImplementation(async (_, body) => ({
    status: "uncertain",
    requestId: (body as { requestId: string }).requestId,
  }));
  await click("Triage with Sage");
  const id = (vi.mocked(write).mock.calls[0][1] as { requestId: string }).requestId;
  expect(onSubmitted).not.toHaveBeenCalled();
  await render(createElement("div"));
  await capture();
  expect(container.querySelector("textarea")!.value).toBe("Check the gate");
  vi.mocked(api).mockResolvedValue({ requestId: id, status: "accepted" });
  await click("Check delivery");
  expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/submissions/" + id);
  expect(write).toHaveBeenCalledTimes(1);
  expect(onSubmitted).toHaveBeenCalledWith("sage");
});

it("protects Brain dump notes through dictation failure, retry and the owning account's sign-out", async () => {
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
  const clickPrefix = async (label: string) => {
    const target = [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) =>
      button.textContent?.startsWith(label),
    )!;
    expect(target, label).toBeTruthy();
    await act(async () => target.click());
  };
  await clickPrefix("Record voice");
  expect(close.disabled).toBe(true);
  expect(submit.disabled).toBe(true);
  vi.mocked(api).mockRejectedValueOnce(new Error("Offline"));
  await clickPrefix("Stop recording");
  expect(submit.disabled).toBe(true);
  expect(field.value).toBe("Call the vet");
  vi.mocked(api).mockResolvedValueOnce({ text: "Check the gate" });
  await clickPrefix("Retry transcription");
  expect(submit.disabled).toBe(false);
  expect(close.disabled).toBe(false);
  expect(field.value).toBe("Call the vet\n\nCheck the gate");
  forgetAccountContent("two");
  expect(hasUnsyncedContent("one")).toBe(true);
  forgetAccountContent("one");
  expect(hasUnsyncedContent("one")).toBe(false);
});
