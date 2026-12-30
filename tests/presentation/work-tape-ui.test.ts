// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Conversation } from "../../src/app/Conversation";
import { WorkTape } from "../../src/app/WorkTape";
import { clearResponseCache, setCsrf } from "../../src/client-api";
import type { SavedConversation } from "../../src/app/storage";
import {
  defaultPreferences,
  type Bootstrap,
  type Bot,
  type ToolCall,
} from "../../src/shared/types";
import { mountRoot, stubMatchMedia, type Mount } from "../ui-harness";
import { allCapabilities } from "../helpers/bootstrap-fixture";
import { conversationProps } from "../helpers/chat-props";

let mount: Mount;

const baseCapabilities = allCapabilities({ queueManagement: { supported: true } });

const makeBoot = (overrides?: Partial<Bootstrap>): Bootstrap => ({
  user: { id: "u1", name: "User", email: "user@example.test" },
  household: [],
  preferences: { ...defaultPreferences },
  bots: [{ id: "bot-1", name: "Scout", shared: true, model: "m", activity: "working" }],
  capabilities: baseCapabilities,
  connection: { connected: true },
  csrfToken: "csrf",
  ...overrides,
});

const scoutBot: Bot = {
  id: "bot-1",
  name: "Scout",
  shared: true,
  model: "m",
  activity: "working",
};

beforeEach(() => {
  vi.useFakeTimers();
  clearResponseCache();
  setCsrf("csrf");
  stubMatchMedia(false);
  mount = mountRoot();
});

it("lists the running turn's tools with their outcomes for screen readers", async () => {
  const calls: ToolCall[] = [
    { id: "a", name: "web_search", status: "completed" },
    { id: "b", name: "terminal", status: "failed" },
    { id: "c", name: "browser_navigate", status: "running" },
  ];
  await mount.render(createElement(WorkTape, { calls }));
  const tape = mount.container.querySelector("ol.work-tape")!;
  expect(tape.getAttribute("aria-label")).toBe("3 steps so far");
  expect(
    [...tape.querySelectorAll("li")].map((item) => [item.className, item.textContent]),
  ).toEqual([
    ["work-tape-step is-completed", "Web search, done"],
    ["work-tape-step is-failed", "Terminal, failed"],
    ["work-tape-step is-running", "Browser navigate, running"],
  ]);
  await mount.render(createElement(WorkTape, { calls: [] }));
  expect(mount.container.querySelector(".work-tape")).toBeNull();
});

it("renders interactive step buttons that notify onSelect and folds steps past 12", async () => {
  const onSelect = vi.fn();
  const calls: ToolCall[] = Array.from({ length: 14 }, (_, i) => ({
    id: `call-${i + 1}`,
    name: i === 13 ? "terminal" : "web_search",
    status: i === 13 ? "running" : "completed",
  }));
  await mount.render(createElement(WorkTape, { calls, onSelect }));
  expect(mount.container.querySelector(".work-tape-more")?.textContent).toBe("+2");
  const buttons = [
    ...mount.container.querySelectorAll<HTMLButtonElement>("button.work-tape-button"),
  ];
  expect(buttons).toHaveLength(12);
  expect(buttons.at(-1)?.getAttribute("aria-label")).toBe("Terminal, running");
  await act(async () => buttons.at(-1)!.click());
  expect(onSelect).toHaveBeenCalledWith("call-14");
});

describe("WorkTape step inspection in Conversation", () => {
  function makeConversation(includeToolMessage = true): SavedConversation {
    const call = {
      id: "tc-1",
      name: "web_search",
      status: "running" as const,
      arguments: '{"q":"weather"}',
      startedAt: "2026-11-10T15:00:00Z",
    };
    return {
      botId: "bot-1",
      sessionId: "s-1",
      version: "v1",
      activity: { state: "working", runId: "run-1" },
      files: [],
      draft: null,
      readPosition: null,
      toolCalls: [call],
      messages: [
        {
          id: "u-1",
          role: "user",
          text: "Check the forecast",
          createdAt: "2026-11-10T14:59:59Z",
          sender: { id: "u1", name: "User" },
        },
        ...(includeToolMessage
          ? [
              {
                id: "t-1",
                role: "tool" as const,
                text: "",
                toolName: "web_search",
                toolCall: call,
                createdAt: "2026-11-10T15:00:00Z",
              },
            ]
          : []),
      ],
    };
  }

  async function renderConversation(
    presentation: "simple" | "advanced",
    includeToolMessage = true,
  ) {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const conv = makeConversation(includeToolMessage);
    const boot = makeBoot({
      preferences: { ...defaultPreferences, presentation },
    });
    await mount.render(
      createElement(
        Conversation,
        conversationProps({
          boot,
          selected: scoutBot,
          conversation: conv,
          state: "working",
          showActivity: true,
          avatarState: "working",
        }),
      ),
    );
    return { scrollIntoView };
  }

  it.each(["advanced", "simple"] as const)(
    "opens ancestor disclosures and scrolls to the matching tool call in %s mode when clicking a WorkTape step",
    async (presentation) => {
      const { scrollIntoView } = await renderConversation(presentation, true);
      const turnWork = mount.container.querySelector<HTMLDetailsElement>("details.turn-work")!;
      const toolCalls = turnWork.querySelector<HTMLDetailsElement>("details.tool-calls")!;
      const detail = mount.container.querySelector<HTMLDetailsElement>(
        '[data-tool-call-id="tc-1"]',
      )!;
      expect(turnWork.open).toBe(false);
      expect(toolCalls.open).toBe(false);
      expect(detail.open).toBe(false);

      const stepButton = mount.container.querySelector<HTMLButtonElement>(
        'button.work-tape-button[aria-label="Web search, running"]',
      )!;
      expect(stepButton).not.toBeNull();
      // Under stubMatchMedia(false), reduced motion is enabled by default so scroll uses "auto".
      await act(async () => stepButton.click());

      expect(turnWork.open).toBe(true);
      expect(toolCalls.open).toBe(true);
      expect(detail.open).toBe(true);
      expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "auto", block: "center" });

      // When motion is allowed, scrolling uses smooth behavior.
      stubMatchMedia(false, { allowMotion: true });
      await act(async () => stepButton.click());
      expect(scrollIntoView).toHaveBeenLastCalledWith({ behavior: "smooth", block: "center" });
    },
  );

  it("falls back to opening the latest .turn-work disclosure when the clicked tool call has no rendered node yet", async () => {
    stubMatchMedia(false, { allowMotion: true });
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const conv = makeConversation(true);
    conv.toolCalls = [
      ...conv.toolCalls!,
      { id: "tc-unrendered", name: "terminal", status: "running" },
    ];
    const boot = makeBoot({
      preferences: { ...defaultPreferences, presentation: "simple" },
    });
    await mount.render(
      createElement(
        Conversation,
        conversationProps({
          boot,
          selected: scoutBot,
          conversation: conv,
          state: "working",
          showActivity: true,
          avatarState: "working",
        }),
      ),
    );

    const turnWork = mount.container.querySelector<HTMLDetailsElement>("details.turn-work")!;
    const toolCalls = turnWork.querySelector<HTMLDetailsElement>("details.tool-calls")!;
    expect(turnWork.open).toBe(false);
    expect(toolCalls.open).toBe(false);

    const stepButton = mount.container.querySelector<HTMLButtonElement>(
      'button.work-tape-button[aria-label="Terminal, running"]',
    )!;
    await act(async () => stepButton.click());

    expect(turnWork.open).toBe(true);
    expect(toolCalls.open).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });
});
