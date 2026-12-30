// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { ChatHeader } from "../../src/app/ChatHeader";
import type { Bootstrap, Bot } from "../../src/shared/types";
import { mountRoot } from "../ui-harness";

const bot = {
  id: "ranch",
  name: "Ranch hand",
  model: "claude-opus-5-5",
  modelName: "Claude Opus 5.5",
  provider: "anthropic",
  shared: true,
  activity: "idle",
} as Bot;
const boot = (presentation: "simple" | "advanced") =>
  ({
    preferences: { presentation, modelFavorites: [] },
    capabilities: { botConfiguration: { supported: true } },
  }) as unknown as Bootstrap;
let mount: ReturnType<typeof mountRoot>;
beforeEach(() => {
  mount = mountRoot();
});
const render = async (presentation: "simple" | "advanced", selected: Bot = bot) => {
  await mount.render(
    createElement(ChatHeader, {
      view: "conversation",
      boot: boot(presentation),
      selected,
      avatarState: "idle",
      railOpen: false,
      onOpenRail: vi.fn(),
      onDetails: vi.fn(),
      onModelSaved: vi.fn(),
    }),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
};
const chip = () => mount.container.querySelector<HTMLButtonElement>(".chat-model > button");

it("shows the model's display name with its provider mark beside the name in Advanced, as a control apart from the identity button", async () => {
  await render("advanced");
  expect(chip()?.textContent).toBe("Claude Opus 5.5");
  expect(chip()?.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon")).toBe(
    "anthropic",
  );
  expect(chip()?.getAttribute("aria-label")).toContain("Claude Opus 5.5");
  expect(chip()?.title).toBe("anthropic / claude-opus-5-5");
  // A button inside a button is invalid, so the chip must sit beside the identity button.
  expect(chip()?.closest(".chat-identity")).toBeNull();
  expect(mount.container.querySelector(".chat-name")?.textContent).toBe("Ranch hand");
});
it("opens details from the avatar too, while the name button stays the one control to tab to", async () => {
  const onDetails = vi.fn();
  await mount.render(
    createElement(ChatHeader, {
      view: "conversation",
      boot: boot("advanced"),
      selected: bot,
      avatarState: "idle",
      railOpen: false,
      onOpenRail: vi.fn(),
      onDetails,
      onModelSaved: vi.fn(),
    }),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  const avatar = mount.container.querySelector<HTMLElement>(".chat-identity-avatar")!;
  expect(avatar.getAttribute("aria-hidden")).toBe("true");
  expect(avatar.querySelector("button, [tabindex]")).toBeNull();
  // The chip sits beside the name button, not over a spare line inside it.
  expect(
    mount.container.querySelector(".chat-identity .chat-summary, .chat-model-reserve"),
  ).toBeNull();
  (document.activeElement as HTMLElement | null)?.blur();
  await act(async () => avatar.click());
  expect(onDetails).toHaveBeenCalledWith(bot);
  // Details returns focus to whatever held it when it opened, so that must be the name button.
  expect(document.activeElement).toBe(mount.container.querySelector(".chat-identity"));
});
it("never shows the model in Simple", async () => {
  await render("simple");
  expect(chip()).toBeNull();
  expect(mount.container.querySelector(".chat-audience")?.textContent).toBe("Household");
  expect(mount.container.textContent).not.toMatch(/Claude|opus|anthropic/i);
});
it("falls back to the model identifier when the server sent no display name", async () => {
  const { modelName: _m, provider: _p, ...minimalBot } = bot;
  await render("advanced", minimalBot);
  expect(chip()?.textContent).toBe("claude-opus-5-5");
  expect(chip()?.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon")).toBe(
    "generic",
  );
});
it("keeps the chip but disables it while the connection is lost", async () => {
  await mount.render(
    createElement(ChatHeader, {
      view: "conversation",
      boot: boot("advanced"),
      selected: bot,
      avatarState: "idle",
      railOpen: false,
      modelLocked: true,
      onOpenRail: vi.fn(),
      onDetails: vi.fn(),
      onModelSaved: vi.fn(),
    }),
  );
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  expect(chip()?.disabled).toBe(true);
});

it.each(["simple", "advanced"] as const)(
  "keeps the audience in the details target in %s mode",
  async (presentation) => {
    for (const [selected, audience] of [
      [bot, "Household"],
      [{ ...bot, shared: false }, "Household"],
      [
        { ...bot, name: "An assistant with a really long name", shared: false, ownerId: "me" },
        "Only you",
      ],
    ] as const) {
      await render(presentation, selected);
      const target = mount.container.querySelector(".chat-identity")!;
      expect(target.querySelector(".chat-audience")?.textContent).toBe(audience);
      expect(target.querySelector(".chat-identity-avatar")).not.toBeNull();
      expect(target.querySelector("button")).toBeNull();
    }
  },
);
