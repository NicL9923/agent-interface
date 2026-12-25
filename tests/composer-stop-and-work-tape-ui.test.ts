// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Composer, inlineSlotWidth } from "../src/app/Composer";
import { Conversation } from "../src/app/Conversation";
import { clearResponseCache, setCsrf } from "../src/client-api";
import type { SavedConversation } from "../src/app/storage";
import type { Draft } from "../src/app/storage";
import { defaultPreferences, type Bootstrap, type Bot } from "../src/shared/types";
import { advance, mountRoot, stubMatchMedia, type Mount } from "./ui-harness";
import { allCapabilities } from "./helpers/bootstrap-fixture";
import { composerProps, conversationProps } from "./helpers/chat-props";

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

// tests/setup-ui.ts unmounts React, flushes one frame, restores real timers, and unstubs globals in afterEach.

describe("Composer Stop + Send side-by-side controls (#1)", () => {
  function renderComposer({
    boot = makeBoot(),
    bot = scoutBot,
    active = true,
    sending = false,
    text = "",
    onStop = vi.fn(),
  }: {
    boot?: Bootstrap;
    bot?: Bot;
    active?: boolean;
    sending?: boolean;
    text?: string;
    onStop?: () => void;
  } = {}) {
    const initialDraft: Draft = { botId: bot.id, text, attachments: [] };
    return mount.render(
      createElement(
        Composer,
        composerProps({
          boot,
          selected: bot,
          state: active ? "working" : "idle",
          active,
          draft: initialDraft,
          sending,
          onStop,
        }),
      ),
    );
  }

  it("keeps Stop-only when active with an empty draft, and places Stop + Send side-by-side in .composer-send-actions when draft has content", async () => {
    const onStop = vi.fn();
    const noQueueBot: Bot = {
      ...scoutBot,
      capabilities: { queueManagement: { supported: false } },
    };
    await renderComposer({ bot: noQueueBot, active: true, text: "", onStop });
    const actions = () => mount.container.querySelector<HTMLElement>(".composer-send-actions")!;
    expect(actions().children).toHaveLength(1);
    expect(actions().querySelector(".secondary-stop")).toBeNull();
    expect(actions().querySelector('[aria-label="Stop response"]')).not.toBeNull();

    await renderComposer({ bot: noQueueBot, active: true, text: "Check the logs too", onStop });
    const buttons = [...actions().querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.classList.contains("secondary-stop")).toBe(true);
    expect(buttons[0]!.getAttribute("aria-label")).toBe("Stop response");
    expect(buttons[1]!.classList.contains("send-button")).toBe(true);
    expect(buttons[1]!.getAttribute("aria-label")).toBe("Send guidance");

    await act(async () => buttons[0]!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
  });

  it("accounts for the dual-button action container width in inlineSlotWidth", async () => {
    const noQueueBot: Bot = {
      ...scoutBot,
      capabilities: { queueManagement: { supported: false } },
    };
    await renderComposer({ bot: noQueueBot, active: true, text: "" });
    const form = mount.container.querySelector<HTMLFormElement>("form.composer")!;
    Object.defineProperty(form, "clientWidth", { configurable: true, value: 320 });
    const singleSlot = inlineSlotWidth(form);

    await renderComposer({ bot: noQueueBot, active: true, text: "Draft" });
    const dualSlot = inlineSlotWidth(form);
    // Adding the 44px Stop button + 4px gap reduces the available inline text width by 48px.
    expect(singleSlot - dualSlot).toBe(48);
  });

  it("shows queue-only placeholder and Queue message label alongside Stop when steering is disabled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 })),
    );
    const queueOnlyBot: Bot = {
      ...scoutBot,
      capabilities: {
        steering: { supported: false },
        queueManagement: { supported: true },
      },
    };
    await renderComposer({ bot: queueOnlyBot, active: true, text: "Next task" });
    await advance(0);
    const input = mount.container.querySelector<HTMLTextAreaElement>("textarea#message")!;
    expect(input.placeholder).toBe("Queue for next turn…");
    expect(mount.container.querySelector('[aria-label="Queue message"]')).not.toBeNull();
    expect(
      mount.container.querySelector('button.secondary-stop[aria-label="Stop response"]'),
    ).not.toBeNull();
  });
});

describe("WorkTape step inspection in Conversation (#2)", () => {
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
        'button.work-tape-button[aria-label="web_search, running"]',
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
      'button.work-tape-button[aria-label="terminal, running"]',
    )!;
    await act(async () => stepButton.click());

    expect(turnWork.open).toBe(true);
    expect(toolCalls.open).toBe(true);
    expect(scrollIntoView).toHaveBeenCalledWith({ behavior: "smooth", block: "center" });
  });
});
