// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import { BrainDumpDialog } from "../../src/components/BrainDumpDialog";
import { forgetAccountContent, hasUnsyncedContent } from "../../src/app/storage";
import type { Bot } from "../../src/shared/types";
import { click, mountRoot, stubImmediateFrames, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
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
  const id = (vi.mocked(write).mock.calls[0]![1] as { requestId: string }).requestId;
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

it("WEB-19: leaves Check delivery when a receipt reports interrupted and offers Review in chat", async () => {
  const onSubmitted = vi.fn();
  await render(
    createElement(BrainDumpDialog, {
      main: mainBot,
      userId: "one",
      voiceSupported: false,
      onSubmitted,
      onClose: vi.fn(),
    }),
  );
  await typeInto(container.querySelector("textarea")!, "Order hay");
  vi.mocked(write).mockImplementationOnce(async (_, body) => ({
    status: "uncertain",
    requestId: (body as { requestId: string }).requestId,
  }));
  await click("Triage with Sage");
  const firstId = (vi.mocked(write).mock.calls[0]![1] as { requestId: string }).requestId;
  expect(container.textContent).toContain("Delivery is uncertain");

  vi.mocked(api).mockResolvedValueOnce({
    requestId: firstId,
    status: "interrupted",
  });
  await click("Check delivery");
  expect(container.textContent).toContain("interrupted before finishing");
  expect(container.textContent).not.toContain("Delivery is uncertain");
  expect(container.querySelector("textarea")!.value).toBe("Order hay");
  expect(container.textContent).toContain("Review in chat");
  expect(container.textContent).toContain("Send as new request");

  // Sending again uses a new requestId.
  vi.mocked(write).mockImplementationOnce(async (_, body) => ({
    status: "accepted",
    requestId: (body as { requestId: string }).requestId,
  }));
  await click("Send as new request");
  const secondId = (vi.mocked(write).mock.calls[1]![1] as { requestId: string }).requestId;
  expect(secondId).not.toBe(firstId);
  expect(onSubmitted).toHaveBeenCalledWith("sage");
});

it("WEB-27: ignores Ctrl+Enter while IME composition is active", async () => {
  vi.mocked(write).mockResolvedValue({ status: "accepted", requestId: "r1" });
  await render(
    createElement(BrainDumpDialog, {
      main: mainBot,
      userId: "one",
      voiceSupported: false,
      onSubmitted: vi.fn(),
      onClose: vi.fn(),
    }),
  );
  const field = container.querySelector("textarea")!;
  await typeInto(field, "nihao");
  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(write).not.toHaveBeenCalled();

  const key229 = new KeyboardEvent("keydown", {
    key: "Enter",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  Object.defineProperty(key229, "keyCode", { value: 229 });
  await act(async () => {
    field.dispatchEvent(key229);
  });
  expect(write).not.toHaveBeenCalled();

  await act(async () => {
    field.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(write).toHaveBeenCalledTimes(1);
});
