// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Composer, inlineSlotWidth } from "../src/app/Composer";
import { Conversation } from "../src/app/Conversation";
import { clearResponseCache, setCsrf } from "../src/client-api";
import type { SavedConversation } from "../src/app/storage";
import type { Draft } from "../src/app/storage";
import type { QueuedMessage } from "../src/shared/queue";
import { defaultPreferences, type Bootstrap, type Bot } from "../src/shared/types";
import { advance, mountRoot, stubMatchMedia, type Mount } from "./ui-harness";

let mount: Mount;

const baseCapabilities = Object.fromEntries(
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
    "queueManagement",
  ].map((key) => [key, { supported: true }]),
) as Bootstrap["capabilities"];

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
      createElement(Composer, {
        boot,
        selected: bot,
        botId: bot.id,
        prompts: [],
        state: active ? "working" : "idle",
        active,
        connectionLost: false,
        connectionShown: false,
        draft: initialDraft,
        setDraft: vi.fn(),
        draftReady: true,
        uploads: [],
        refusals: [],
        dismissRefusals: vi.fn(),
        previews: {},
        uploading: false,
        upload: vi.fn(),
        retryUpload: vi.fn(),
        cancelUpload: vi.fn(),
        pending: null,
        receipt: null,
        sending,
        send: vi.fn(async () => {}),
        retry: vi.fn(),
        discard: vi.fn(),
        reviewed: false,
        setReviewed: vi.fn(),
        stopping: false,
        onStop,
      }),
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
    // Buttons live inside the flex container rather than painting over each other in [grid-area:send].
    expect(buttons[0]!.className).not.toContain("[grid-area:send]");
    expect(buttons[1]!.className).not.toContain("[grid-area:send]");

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

  it("restores a queued item's text and attachments into the composer draft on Move to draft (#3)", async () => {
    const queuedItem: QueuedMessage = {
      id: "q-1",
      text: "Also verify backups",
      attachments: [
        { id: "f-keep", name: "existing.txt", mime: "text/plain" },
        { id: "f-new", name: "report.pdf", mime: "application/pdf" },
      ],
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string, init: RequestInit = {}) => {
        const call = `${init.method ?? "GET"} ${input}`;
        if (call === "GET /api/bots/bot-1/queue") {
          return new Response(JSON.stringify({ items: [queuedItem] }), { status: 200 });
        }
        if (call === "DELETE /api/bots/bot-1/queue/q-1") {
          return new Response(JSON.stringify({ items: [] }), { status: 200 });
        }
        throw new Error(`Unexpected request: ${call}`);
      }),
    );

    function Harness() {
      const [draft, setDraft] = useState<Draft>({
        botId: scoutBot.id,
        text: "Current note",
        attachments: [{ id: "f-keep", name: "existing.txt", mime: "text/plain" }],
      });
      return createElement(Composer, {
        boot: makeBoot(),
        selected: scoutBot,
        botId: scoutBot.id,
        prompts: [],
        state: "working",
        active: true,
        connectionLost: false,
        connectionShown: false,
        draft,
        setDraft,
        draftReady: true,
        uploads: [],
        refusals: [],
        dismissRefusals: vi.fn(),
        previews: {},
        uploading: false,
        upload: vi.fn(),
        retryUpload: vi.fn(),
        cancelUpload: vi.fn(),
        pending: null,
        receipt: null,
        sending: false,
        send: vi.fn(async () => {}),
        retry: vi.fn(),
        discard: vi.fn(),
        reviewed: false,
        setReviewed: vi.fn(),
        stopping: false,
        onStop: vi.fn(),
      });
    }

    await mount.render(createElement(Harness));
    await advance(0);
    const moveBtn = mount.container.querySelector<HTMLButtonElement>(
      '[aria-label="Move queued message 1 to draft"]',
    )!;
    expect(moveBtn).not.toBeNull();
    await act(async () => moveBtn.click());
    await advance(0);

    const textarea = mount.container.querySelector<HTMLTextAreaElement>("textarea#message")!;
    expect(textarea.value).toBe("Current note\n\nAlso verify backups");
    const attachmentNames = [...mount.container.querySelectorAll(".attachment-list > li")].map(
      (chip) => chip.textContent,
    );
    expect(attachmentNames.join(" ")).toContain("existing.txt");
    expect(attachmentNames.join(" ")).toContain("report.pdf");
    // Deduplicated f-keep: only 2 chips total.
    expect(attachmentNames).toHaveLength(2);
    // Queue panel hides once empty.
    expect(mount.container.querySelector(".queue-panel")).toBeNull();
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
    const scrollRef = { current: null as HTMLDivElement | null };
    const endSpaceRef = { current: null as HTMLDivElement | null };
    const boot = makeBoot({
      preferences: { ...defaultPreferences, presentation },
    });
    await mount.render(
      createElement(Conversation, {
        boot,
        selected: scoutBot,
        botId: scoutBot.id,
        conversation: conv,
        canonical: conv,
        ownRows: new Set<string>(),
        echo: null,
        state: "working",
        showActivity: true,
        avatarState: "working",
        connectionLost: false,
        connectionShown: false,
        offline: false,
        appUnavailable: false,
        checkingConnection: false,
        reconnect: vi.fn(async () => {}),
        error: "",
        setError: vi.fn(),
        notifications: {
          supported: false,
          permission: "default",
          subscribed: false,
          busy: false,
          error: "",
          notice: "",
          dismissed: true,
          enable: vi.fn(async () => {}),
          disable: vi.fn(async () => {}),
          dismiss: vi.fn(),
          test: vi.fn(async () => {}),
        } as never,
        scroll: scrollRef,
        endSpace: endSpaceRef,
        content: () => {},
        history: {
          complete: true,
          earlier: false,
          loading: false,
          failed: false,
          atLatest: true,
          atAttention: false,
          unseen: 0,
          loadEarlier: vi.fn(),
          jumpToLatest: vi.fn(),
          refresh: vi.fn(),
          openMessage: vi.fn(async () => true),
        } as never,
        reply: null,
        onScroll: vi.fn(),
        onCreate: vi.fn(),
        onDraft: vi.fn(() => 0),
        onRoutineResults: vi.fn(),
        onHideRoutineRuns: vi.fn(),
        startFormSend: vi.fn(),
        settleFormSend: vi.fn(),
      }),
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
    const scrollRef = { current: null as HTMLDivElement | null };
    const endSpaceRef = { current: null as HTMLDivElement | null };
    const boot = makeBoot({
      preferences: { ...defaultPreferences, presentation: "simple" },
    });
    await mount.render(
      createElement(Conversation, {
        boot,
        selected: scoutBot,
        botId: scoutBot.id,
        conversation: conv,
        canonical: conv,
        ownRows: new Set<string>(),
        echo: null,
        state: "working",
        showActivity: true,
        avatarState: "working",
        connectionLost: false,
        connectionShown: false,
        offline: false,
        appUnavailable: false,
        checkingConnection: false,
        reconnect: vi.fn(async () => {}),
        error: "",
        setError: vi.fn(),
        notifications: {
          supported: false,
          permission: "default",
          subscribed: false,
          busy: false,
          error: "",
          notice: "",
          dismissed: true,
          enable: vi.fn(async () => {}),
          disable: vi.fn(async () => {}),
          dismiss: vi.fn(),
          test: vi.fn(async () => {}),
        } as never,
        scroll: scrollRef,
        endSpace: endSpaceRef,
        content: () => {},
        history: {
          complete: true,
          earlier: false,
          loading: false,
          failed: false,
          atLatest: true,
          atAttention: false,
          unseen: 0,
          loadEarlier: vi.fn(),
          jumpToLatest: vi.fn(),
          refresh: vi.fn(),
          openMessage: vi.fn(async () => true),
        } as never,
        reply: null,
        onScroll: vi.fn(),
        onCreate: vi.fn(),
        onDraft: vi.fn(() => 0),
        onRoutineResults: vi.fn(),
        onHideRoutineRuns: vi.fn(),
        startFormSend: vi.fn(),
        settleFormSend: vi.fn(),
      }),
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
