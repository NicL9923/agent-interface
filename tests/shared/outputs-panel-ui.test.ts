// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import { OutputsPanel } from "../../src/components/OutputsPanel";
import { defaultPreferences, type Bootstrap, type Bot } from "../../src/shared/types";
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
  model: "claude-opus-5-5",
  shared: false,
  ownerId: "one",
  activity: "idle",
};

const bootstrap: Bootstrap = {
  user: { id: "one", name: "Nic", email: "nic@example.test" },
  household: [{ id: "one", name: "Nic", email: "nic@example.test" }],
  preferences: { ...defaultPreferences, mainBotId: "sage" },
  bots: [mainBot],
  connection: { connected: true },
  capabilities: {
    routines: { supported: true },
  } as unknown as Bootstrap["capabilities"],
  csrfToken: "csrf",
};

it("renders cross-assistant deliverables in OutputsPanel", async () => {
  vi.mocked(api).mockResolvedValue({
    items: [
      {
        id: "card:sage:m1:c1",
        kind: "card",
        botId: "sage",
        botName: "Sage",
        messageId: "m1",
        createdAt: "2026-11-26T12:00:00Z",
        title: "Follow-up with vet",
        subtitle: "Appointment",
        card: {
          id: "c1",
          type: "email",
          title: "Follow-up with vet",
          to: ["vet@example.test"],
          subject: "Appointment",
          body: "Confirming Friday at 2pm.",
        },
      },
      {
        id: "card:sage:m2:c2",
        kind: "card",
        botId: "sage",
        botName: "Sage",
        messageId: "m2",
        createdAt: "2026-11-26T13:00:00Z",
        title: "Bank inquiry",
        subtitle: "Wire transfer",
        card: {
          id: "c2",
          type: "email",
          title: "Bank inquiry",
          to: ["bank@example.test"],
          subject: "Wire transfer",
          body: "Checking status of the transfer.",
        },
      },
    ],
  });
  const onOpenMessage = vi.fn();
  await render(createElement(OutputsPanel, { bootstrap, onOpenMessage }));
  const mailtoLink = () => container.querySelector<HTMLAnchorElement>('a[href^="mailto:"]');
  expect(
    container.querySelector('[data-output="card:sage:m1:c1"]')?.getAttribute("aria-current"),
  ).toBe("true");
  expect(
    container.querySelector('[data-output="card:sage:m2:c2"]')?.getAttribute("aria-current"),
  ).toBeNull();
  expect(container.textContent).toContain("Follow-up with vet");
  expect(container.textContent).toContain("Confirming Friday at 2pm.");
  expect(mailtoLink()?.getAttribute("href")).toContain("mailto:vet@example.test");
  expect(mailtoLink()?.getAttribute("href")).toContain("Appointment");
  expect(mailtoLink()?.getAttribute("href")).toContain("Confirming%20Friday%20at%202pm.");

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-output="card:sage:m2:c2"]')!.click();
  });
  expect(
    container.querySelector('[data-output="card:sage:m2:c2"]')?.getAttribute("aria-current"),
  ).toBe("true");
  expect(
    container.querySelector('[data-output="card:sage:m1:c1"]')?.getAttribute("aria-current"),
  ).toBeNull();
  expect(container.textContent).toContain("Checking status of the transfer.");
  expect(container.textContent).not.toContain("Confirming Friday at 2pm.");
  expect(mailtoLink()?.getAttribute("href")).toContain("mailto:bank@example.test");
  expect(mailtoLink()?.getAttribute("href")).toContain("Wire%20transfer");
  expect(mailtoLink()?.getAttribute("href")).toContain("Checking%20status%20of%20the%20transfer.");

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-output="card:sage:m1:c1"]')!.click();
  });
  expect(container.textContent).toContain("Confirming Friday at 2pm.");
  expect(mailtoLink()?.getAttribute("href")).toContain("mailto:vet@example.test");

  await click("Open in chat");
  expect(onOpenMessage).toHaveBeenCalledWith("sage", "m1");
});

it("does not replay the previous Outputs search query after clearing and typing a new one", async () => {
  vi.useFakeTimers();
  vi.mocked(api).mockResolvedValue({ items: [] });
  await render(createElement(OutputsPanel, { bootstrap, onOpenMessage: vi.fn() }));
  const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;

  await typeInto(search, "abc");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/deliverables?kind=all&q=abc");

  await typeInto(search, "");
  const callsAfterClear = vi.mocked(api).mock.calls.length;

  await typeInto(search, "x");
  const callsBeforeDebounce = vi
    .mocked(api)
    .mock.calls.slice(callsAfterClear)
    .map(([path]) => String(path));
  expect(callsBeforeDebounce).not.toContain("/deliverables?kind=all&q=abc");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
  expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/deliverables?kind=all&q=x");
});
