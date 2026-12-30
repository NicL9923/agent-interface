// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "../../src/client-api";
import { Sidebar } from "../../src/app/Sidebar";
import { defaultPreferences, type Bootstrap, type Bot } from "../../src/shared/types";
import { mountRoot } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).strictClientApi(await original()),
);

let root: Root, container: HTMLDivElement, props: ComponentProps<typeof Sidebar>;
const bot = (id: string, activity: Bot["activity"], extra: Partial<Bot> = {}): Bot => ({
  id,
  name: id,
  model: "m",
  shared: true,
  activity,
  lastMessage: { text: `Last words from ${id}` },
  ...extra,
});
const page = (botId: string, changes: object = {}) => ({
  botId,
  messages: [],
  files: [],
  activity: { state: "idle" },
  ...changes,
});
const pages: Record<string, object> = {
  bank: page("bank", {
    attention: [{ id: "a", kind: "secure", title: "Sign in to your bank", detail: "" }],
  }),
  garden: page("garden", {
    attention: [
      {
        id: "q",
        kind: "clarify",
        title: "Question",
        detail: "",
        questions: [{ id: "1", prompt: "Which beds?" }],
      },
    ],
  }),
  cook: page("cook", { activity: { state: "failed", detail: "The sign-in failed." } }),
};
const reads = () =>
  vi
    .mocked(api)
    .mock.calls.map(([path]) => String(path).split("?")[0])
    .filter((path): path is string => path !== undefined);

beforeEach(() => {
  ({ container, root } = mountRoot());
  vi.mocked(api).mockReset();
  vi.mocked(api).mockImplementation(async (path: string) => pages[path.split("/")[2] ?? ""]);
  props = {
    boot: {
      user: { id: "one", name: "One" },
      preferences: { ...defaultPreferences, favorites: ["bank"] },
      bots: [
        bot("bank", "blocked"),
        bot("garden", "waiting"),
        bot("cook", "failed"),
        bot("idle", "idle"),
      ],
    } as Bootstrap,
    botId: "",
    readThrough: {},
    view: "today",
    state: "idle",
    connectionLost: false,
    offline: false,
    mobile: false,
    open: true,
    update: null,
    onSelectBot: vi.fn(),
    onView: vi.fn(),
    onAutomations: vi.fn(),
    onNewBot: vi.fn(),
    onSettings: vi.fn(),
    onUsage: vi.fn(),
    onSignOut: vi.fn(),
    onPin: vi.fn(),
    onBotSettings: vi.fn(),
    onMoveToSection: vi.fn(),
    onNewSection: vi.fn(),
  };
});
const render = () => act(async () => root.render(createElement(Sidebar, props)));
const rowText = (name: string) =>
  [...container.querySelectorAll(".bot-item")].find(
    (row) => row.querySelector("strong, .pinned-name")?.textContent === name,
  )!.textContent;

it("says why an assistant needs you or failed, and reads nothing for the rest", async () => {
  await render();
  expect(rowText("bank")).toContain("Needs your help");
  expect(rowText("bank")).toContain("Sign in to your bank");
  expect(rowText("garden")).toContain("Needs your help: Which beds?");
  expect(rowText("cook")).toContain("Failed: The sign-in failed.");
  expect(rowText("idle")).toContain("Last words from idle");
  expect(reads().sort()).toEqual([
    "/bots/bank/conversation",
    "/bots/cook/conversation",
    "/bots/garden/conversation",
  ]);
});

it("keeps the plain state when the reason can't be read", async () => {
  vi.mocked(api).mockRejectedValue(new Error("offline"));
  await render();
  expect(rowText("cook")).toContain("Failed");
  expect(rowText("cook")).not.toContain("Failed:");
});

it("rereads only the assistant whose state or message time changed", async () => {
  await render();
  expect(reads().sort()).toEqual([
    "/bots/bank/conversation",
    "/bots/cook/conversation",
    "/bots/garden/conversation",
  ]);
  vi.mocked(api).mockClear();

  props = {
    ...props,
    boot: {
      ...props.boot,
      bots: props.boot.bots.map((item) =>
        item.id === "cook"
          ? { ...item, lastMessage: { text: "Updated error", at: "2026-11-10T12:00:00Z" } }
          : item,
      ),
    },
  };
  await render();
  expect(reads()).toEqual(["/bots/cook/conversation"]);
  expect(rowText("bank")).toContain("Sign in to your bank");
  expect(rowText("garden")).toContain("Which beds?");
  expect(rowText("cook")).toContain("The sign-in failed.");
});

it("retries a failed reason read on the next change without rereading succeeded ones", async () => {
  let failCook = true;
  vi.mocked(api).mockImplementation(async (path: string) => {
    const id = path.split("/")[2];
    if (id === "cook" && failCook) throw new Error("temporary failure");
    return pages[id ?? ""];
  });
  await render();
  expect(rowText("cook")).not.toContain("Failed:");
  vi.mocked(api).mockClear();

  failCook = false;
  props = {
    ...props,
    boot: {
      ...props.boot,
      bots: props.boot.bots.map((item) =>
        item.id === "garden"
          ? { ...item, lastMessage: { text: "Updated", at: "2026-11-10T12:05:00Z" } }
          : item,
      ),
    },
  };
  await render();
  expect(reads().sort()).toEqual(["/bots/cook/conversation", "/bots/garden/conversation"]);
  expect(rowText("cook")).toContain("Failed: The sign-in failed.");
});

it("keeps Today, Outputs and Automations ahead of the pins, and marks only the page on screen", async () => {
  const current = () =>
    [...container.querySelectorAll('[aria-current="page"]')].map((node) =>
      node.textContent?.trim(),
    );
  await render();
  const links = container.querySelector(".home-links")!;
  expect(
    links.compareDocumentPosition(container.querySelector(".home-pinned")!) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).toBeTruthy();
  expect(current()).toEqual(["Today"]);
  // Back on a phone's home, the page left behind is no longer current, but focus can still find it.
  props = { ...props, mobile: true, open: true };
  await render();
  expect(current()).toEqual([]);
  expect(container.querySelector("[data-here]")?.textContent?.trim()).toBe("Today");
});
