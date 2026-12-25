// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../src/client-api";
import { ChannelCreateDialog } from "../src/components/ChannelCreateDialog";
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

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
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

it("creates a topic channel and opens it", async () => {
  vi.mocked(write).mockResolvedValue({
    channel: { botId: "finances", name: "#Finances" },
    bot: { id: "finances", name: "#Finances" },
  });
  const onCreated = vi.fn();
  await render(
    createElement(ChannelCreateDialog, {
      main: mainBot,
      onClose: vi.fn(),
      onCreated,
    }),
  );
  const input = container.querySelector("input")!;
  await typeInto(input, "Finances");
  await click("Create channel");
  expect(write).toHaveBeenCalledWith("/channels", {
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    topic: "Finances",
  });
  expect(onCreated).toHaveBeenCalledWith("finances");
});

it("reuses the same requestId when retrying a failed channel create and replaces it on edit", async () => {
  vi.mocked(write)
    .mockRejectedValueOnce(new Error("Lost connection"))
    .mockRejectedValueOnce(new Error("Still offline"))
    .mockResolvedValueOnce({
      channel: { botId: "budget", name: "#Budget" },
      bot: { id: "budget", name: "#Budget" },
    });
  const onCreated = vi.fn();
  await render(createElement(ChannelCreateDialog, { main: mainBot, onClose: vi.fn(), onCreated }));
  const input = container.querySelector("input")!;
  await typeInto(input, "Finances");
  await click("Create channel");
  await click("Create channel");
  const firstId = (vi.mocked(write).mock.calls[0]?.[1] as { requestId?: string })?.requestId;
  const retryId = (vi.mocked(write).mock.calls[1]?.[1] as { requestId?: string })?.requestId;
  expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
  expect(retryId).toBe(firstId);

  await typeInto(input, "Budget");
  await click("Create channel");
  const editedId = (vi.mocked(write).mock.calls[2]?.[1] as { requestId?: string })?.requestId;
  expect(editedId).toMatch(/^[0-9a-f-]{36}$/);
  expect(editedId).not.toBe(firstId);
  expect(onCreated).toHaveBeenCalledWith("budget");
});
