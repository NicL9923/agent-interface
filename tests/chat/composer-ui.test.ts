// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Composer, inlineSlotWidth } from "../../src/app/Composer";
import { clearResponseCache, setCsrf } from "../../src/client-api";
import type { Draft } from "../../src/app/storage";
import { defaultPreferences, type Bootstrap, type Bot } from "../../src/shared/types";
import { advance, mountRoot, stubMatchMedia, type Mount } from "../ui-harness";
import { allCapabilities } from "../helpers/bootstrap-fixture";
import { composerProps } from "../helpers/chat-props";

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

describe("Composer Stop + Send side-by-side controls", () => {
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
