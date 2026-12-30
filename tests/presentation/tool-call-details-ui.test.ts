// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError, api, clearResponseCache } from "../../src/client-api";
import { ActionReceipt } from "../../src/components/ActionReceipt";
import { ToolCalls } from "../../src/app/conversation/TurnDetails";
import { liveRowId } from "../../src/app/transcript-window";
import type { Message, ToolCall } from "../../src/shared/types";
import { mountRoot } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

const output = "line of output\n".repeat(200);
const whole: ToolCall = {
  id: "call-1",
  name: "terminal",
  status: "completed",
  arguments: JSON.stringify({ command: "ls -la /var/log" }),
  result: JSON.stringify({ ok: true, url: "https://ci.example.test/run/7", output }),
  startedAt: "2026-12-01T10:00:00.000Z",
  completedAt: "2026-12-01T10:00:02.000Z",
};
// As the server sends it to a read asking for previews.
const preview: ToolCall = {
  ...whole,
  result: JSON.stringify({ ok: true, url: "https://ci.example.test/run/7", output: "line of…" }),
  compacted: true,
};
const row = (call: ToolCall): Message => ({
  id: "row-1",
  role: "tool",
  text: call.result ?? "",
  toolName: call.name,
  toolCall: call,
});
const path = "/bots/ranch/tool-calls/call-1?messageId=row-1";

let root: Root, container: HTMLDivElement;
let online = true;
beforeEach(() => {
  // Each test is a fresh session: nothing read before answers for it.
  clearResponseCache();
  vi.mocked(api).mockReset();
  online = true;
  vi.spyOn(navigator, "onLine", "get").mockImplementation(() => online);
  ({ root, container } = mountRoot());
});
afterEach(() => vi.restoreAllMocks());

// `bot: null` renders the calls with no assistant to ask, as a default would otherwise fill in.
const render = (
  call: ToolCall,
  { advanced = true, bot = "ranch" }: { advanced?: boolean; bot?: string | null } = {},
) =>
  act(async () =>
    root.render(
      createElement(ToolCalls, {
        messages: [row(call)],
        advanced,
        disconnected: false,
        recipient: "Ranch hand",
        ...(bot !== null ? { botId: bot } : {}),
      }),
    ),
  );
/** Opens or closes the call's own fold, inside its group's, as a person clicking it would. */
async function toggle(selector = ".tool-call-detail") {
  const group = container.querySelector<HTMLDetailsElement>("details.tool-calls")!;
  const call = container.querySelector<HTMLDetailsElement>(selector)!;
  await act(async () => {
    group.open = true;
    call.open = !call.open;
    // A details element announces its toggle on a later task.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
const reads = () => vi.mocked(api).mock.calls.map(([url]) => url);
const resultText = () =>
  container.querySelector('[aria-label="Result from Terminal"]')?.textContent ?? "";
const note = () => container.querySelector(".tool-call-note")?.textContent ?? "";

it("reads a previewed call whole only when it opens, and never again this session", async () => {
  vi.mocked(api).mockResolvedValue(whole);
  await render(preview);
  expect(reads()).toEqual([]);
  expect(resultText()).toBe(preview.result);

  await toggle();
  expect(reads()).toEqual([path]);
  expect(resultText()).toBe(whole.result);
  expect(note()).toBe("");

  // Closing, opening again, and a fresh render of the same preview, as after a refetch, read nothing more.
  await toggle();
  await toggle();
  await act(async () => root.unmount());
  ({ root, container } = mountRoot());
  await render(preview);
  expect(resultText()).toBe(whole.result);
  expect(reads()).toEqual([path]);
});

it("says it is loading while the read is on its way, and shares one read between views", async () => {
  let answer!: (call: ToolCall) => void;
  vi.mocked(api).mockImplementation(() => new Promise((resolve) => (answer = resolve as never)));
  await render(preview);
  await toggle();
  expect(note()).toBe("Loading the full details…");
  expect(container.querySelector(".tool-call-note")?.getAttribute("role")).toBe("status");
  expect(resultText()).toBe(preview.result);
  await act(async () => answer(whole));
  expect(note()).toBe("");
  expect(resultText()).toBe(whole.result);
  expect(reads()).toEqual([path]);
});

it("keeps the preview and offers a retry when the read fails", async () => {
  vi.mocked(api).mockRejectedValueOnce(new ApiError("Server unavailable", 503));
  await render(preview);
  await toggle();
  expect(note()).toContain("Couldn't load the full details. This is a preview.");
  expect(container.querySelector(".tool-call-note")?.getAttribute("role")).toBe("alert");
  expect(resultText()).toBe(preview.result);

  vi.mocked(api).mockResolvedValueOnce(whole);
  const retry = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Try again",
  )!;
  await act(async () => retry.click());
  expect(resultText()).toBe(whole.result);
  expect(reads()).toEqual([path, path]);
});

it("says a call the conversation no longer holds is gone, with nothing to retry", async () => {
  vi.mocked(api).mockRejectedValue(new ApiError("That tool call is no longer here.", 404));
  await render(preview);
  await toggle();
  expect(note()).toBe("The full details are no longer available. This is a preview.");
  expect(container.querySelector(".tool-call-note button")).toBeNull();
});

it("waits offline without reading, then reads as soon as the device is back online", async () => {
  online = false;
  vi.mocked(api).mockResolvedValue(whole);
  await render(preview);
  await toggle();
  expect(reads()).toEqual([]);
  expect(note()).toContain("You're offline, so this is a preview.");

  online = true;
  await act(async () => {
    window.dispatchEvent(new Event("online"));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(reads()).toEqual([path]);
  expect(resultText()).toBe(whole.result);
});

it("reads nothing for a call that arrived whole, or one with no assistant to ask", async () => {
  await render(whole);
  await toggle();
  await act(async () => root.unmount());
  ({ root, container } = mountRoot());
  await render(preview, { bot: null });
  await toggle();
  expect(reads()).toEqual([]);
  expect(resultText()).toBe(preview.result);
  expect(note()).toBe("");
});

it("opens a previewed receipt whole, with the outcome the tool reported", async () => {
  vi.mocked(api).mockResolvedValue(whole);
  await render(preview, { advanced: false });
  const summary = () => container.querySelector(".action-receipt summary")?.textContent;
  // The preview stays a JSON object, so the folded receipt already reads the outcome.
  expect(summary()).toBe("Tool reported success · Terminal");
  await toggle(".action-receipt");
  expect(reads()).toEqual([path]);
  expect(resultText()).toBe(whole.result);
  expect(container.querySelector<HTMLAnchorElement>(".action-receipt a")?.href).toBe(
    "https://ci.example.test/run/7",
  );
});

it("reads nothing for a previewed receipt shown outside a conversation, as in search", async () => {
  await act(async () => root.render(createElement(ActionReceipt, { call: preview })));
  const receipt = container.querySelector<HTMLDetailsElement>(".action-receipt")!;
  await act(async () => {
    receipt.open = true;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(reads()).toEqual([]);
  expect(note()).toBe("");
});

it("reads a call not yet placed in a saved row by its ID alone, afresh each time", async () => {
  vi.mocked(api).mockResolvedValue(whole);
  const unplaced = async () => {
    await act(async () =>
      root.render(
        createElement(ToolCalls, {
          messages: [{ ...row(preview), id: liveRowId(preview.id) }],
          advanced: true,
          disconnected: false,
          recipient: "Ranch hand",
          botId: "ranch",
        }),
      ),
    );
    await toggle();
  };
  await unplaced();
  expect(reads()).toEqual(["/bots/ranch/tool-calls/call-1"]);
  expect(resultText()).toBe(whole.result);
  // A later turn may reuse the ID, so nothing read by ID alone is kept for the session.
  await act(async () => root.unmount());
  ({ root, container } = mountRoot());
  clearResponseCache();
  await unplaced();
  expect(reads()).toHaveLength(2);
});
