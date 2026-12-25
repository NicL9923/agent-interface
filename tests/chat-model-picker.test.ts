// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { clearModelCache } from "../src/app/model-cache";
import { ChatModelPicker } from "../src/components/ChatModelPicker";
import { ApiError, api, write } from "../src/client-api";
import type { Bootstrap, Bot, ModelCatalog } from "../src/shared/types";
import { click, mountRoot, typeInto } from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);
const catalog: ModelCatalog = {
  provider: "house",
  model: "saved-model",
  providers: [
    {
      id: "house",
      name: "House provider",
      authenticated: true,
      models: [
        { id: "saved-model", name: "Saved model", available: true },
        { id: "new-model", name: "New model", available: true },
      ],
    },
  ],
};
const bot = {
  id: "ranch",
  name: "Ranch hand",
  description: "Help",
  instructions: "Be kind.",
  model: "saved-model",
  provider: "house",
  shared: true,
  enabledMcpServers: ["calendar"],
  activity: "idle",
} as Bot;
const bootstrap = {
  capabilities: { botConfiguration: { supported: true } },
  preferences: { modelFavorites: [] },
} as unknown as Bootstrap;
let container: HTMLDivElement, root: Root;
const onSaved = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      if (!this.open) return;
      this.open = false;
      queueMicrotask(() => this.dispatchEvent(new Event("close")));
    },
  });
  clearModelCache();
  vi.clearAllMocks();
  vi.mocked(write).mockReset();
  vi.mocked(api).mockImplementation(
    async <T>(path: string) =>
      (path.endsWith("/inference")
        ? { reasoning: "high", speed: "normal" }
        : path === "/bots/ranch"
          ? bot
          : catalog) as T,
  );
  ({ container, root } = mountRoot());
});
const render = (value: Bot = bot, disabled = false) =>
  act(async () =>
    root.render(createElement(ChatModelPicker, { bot: value, bootstrap, disabled, onSaved })),
  );
const settleFocus = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(30);
  });
const openPicker = async () => {
  await act(async () => trigger().click());
  await settleFocus();
};
const trigger = () => container.querySelector<HTMLButtonElement>(".chat-model > button")!;
// The menu renders in a portal, outside the container.
const press = (name: string) => click(name, document.body);

it("switches the model while resending the assistant's other settings unchanged", async () => {
  vi.mocked(write).mockResolvedValue({});
  await render();
  await openPicker();
  await press("New model");
  expect(write).toHaveBeenCalledWith(
    "/bots/ranch",
    {
      name: "Ranch hand",
      description: "Help",
      instructions: "Be kind.",
      model: "new-model",
      provider: "house",
      shared: true,
      enabledMcpServers: ["calendar"],
      confirmModel: false,
    },
    "PATCH",
  );
  expect(onSaved).toHaveBeenCalledOnce();
  expect(document.body.querySelector(".model-popover")).toBeNull();
});

it("asks before retrying a model the server wants confirmed", async () => {
  vi.mocked(write)
    .mockRejectedValueOnce(
      new ApiError("This model is expensive.", 409, "MODEL_CONFIRMATION_REQUIRED", true),
    )
    .mockResolvedValue({});
  await render();
  await openPicker();
  await press("New model");
  expect(document.body.textContent).toContain("This model is expensive.");
  expect(onSaved).not.toHaveBeenCalled();
  await press("Use this model");
  expect(write).toHaveBeenLastCalledWith(
    "/bots/ranch",
    expect.objectContaining({ model: "new-model", confirmModel: true }),
    "PATCH",
  );
  expect(onSaved).toHaveBeenCalledOnce();
  await settleFocus();
  expect(document.activeElement).toBe(trigger());
});

it("opens by touch without focusing the search field", async () => {
  await render();
  await act(async () => {
    for (const type of ["pointerdown", "pointerup", "click"])
      trigger().dispatchEvent(
        new PointerEvent(type, {
          bubbles: true,
          pointerType: "touch",
          button: 0,
          isPrimary: true,
          detail: 1,
        }),
      );
  });
  await settleFocus();
  const popup = document.body.querySelector(".model-popover");
  expect(popup).not.toBeNull();
  expect(document.activeElement).toBe(popup);
  expect(document.activeElement).not.toBe(document.body.querySelector("input[type=search]"));
});

it("keeps keyboard focus on a visible error after a model write fails", async () => {
  vi.mocked(write).mockRejectedValueOnce(new Error("Model request failed"));
  await render();
  await openPicker();
  await press("New model");
  const error = document.body.querySelector('[role="alert"]');
  expect(error?.textContent).toContain("Model request failed");
  expect(document.activeElement).toBe(error);
  expect(document.body.querySelector(".model-popover")).not.toBeNull();
  expect(onSaved).not.toHaveBeenCalled();
  await act(async () =>
    document.body.querySelector<HTMLButtonElement>('[aria-label="Close model picker"]')!.click(),
  );
  await openPicker();
  expect(document.body.textContent).not.toContain("Model request failed");
  expect(document.activeElement).toBe(document.body.querySelector("input[type=search]"));
});

it("keeps search focus and input when background inference loading fails", async () => {
  let fail!: (error: Error) => void;
  vi.mocked(api).mockImplementation(<T>(path: string) =>
    path.endsWith("/inference")
      ? new Promise<T>((_, reject) => {
          fail = reject;
        })
      : Promise.resolve((path === "/bots/ranch" ? bot : catalog) as T),
  );
  await render();
  await openPicker();
  const search = document.body.querySelector<HTMLInputElement>("input[type=search]")!;
  expect(document.activeElement).toBe(search);
  await typeInto(search, "House");
  await act(async () => fail(new Error("Unreadable inference settings")));
  expect(document.body.textContent).toContain("Unreadable inference settings");
  expect(document.activeElement).toBe(search);
  expect(search.value).toBe("House");
});

it("keeps the picker open and restores choice focus after cancelling model confirmation", async () => {
  vi.mocked(write).mockRejectedValueOnce(
    new ApiError("This model is expensive.", 409, "MODEL_CONFIRMATION_REQUIRED", true),
  );
  await render();
  await openPicker();
  const choice = [...document.body.querySelectorAll<HTMLButtonElement>(".model-choice")].find(
    (button) => button.textContent === "New model",
  )!;
  choice.focus();
  await press("New model");
  const confirmation = document.body.querySelector<HTMLDialogElement>('[role="alertdialog"]')!;
  expect(confirmation.textContent).toContain("This model is expensive.");
  expect(document.activeElement?.textContent).toBe("Cancel");
  expect(document.body.querySelector('[data-slot="form-message"]')).toBeNull();
  const escape = new Event("cancel", { cancelable: true });
  await act(async () => confirmation.dispatchEvent(escape));
  await settleFocus();
  expect(escape.defaultPrevented).toBe(true);
  expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.body.querySelector(".model-popover")).not.toBeNull();
  expect(document.activeElement).toBe(choice);
  expect(write).toHaveBeenCalledTimes(1);
});

it("fetches detail before saving when roster instructions are omitted", async () => {
  await render({ ...bot, instructions: undefined });
  expect(trigger().disabled).toBe(false);
  await openPicker();
  await press("New model");
  expect(api).toHaveBeenCalledWith("/bots/ranch");
  expect(write).toHaveBeenCalledWith(
    "/bots/ranch",
    expect.objectContaining({ instructions: "Be kind.", enabledMcpServers: ["calendar"] }),
    "PATCH",
  );
});

it("drops a late confirmation request after switching assistants", async () => {
  let reject!: (error: Error) => void;
  vi.mocked(write).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  await render();
  await openPicker();
  await press("New model");
  await render({ ...bot, id: "kitchen", name: "Kitchen companion" });
  await act(async () =>
    reject(new ApiError("This model is expensive.", 409, "MODEL_CONFIRMATION_REQUIRED", true)),
  );
  await openPicker();
  expect(document.body.textContent).not.toContain("Use this model");
  expect(document.body.textContent).not.toContain("This model is expensive.");
});

it("closes when the assistant can no longer be saved safely and returns focus after a choice", async () => {
  vi.mocked(write).mockResolvedValue({});
  await render();
  await openPicker();
  expect(document.activeElement).toBe(document.body.querySelector("input[type=search]"));
  await render(bot, true);
  expect(document.body.querySelector(".model-popover")).toBeNull();
  await render();
  await openPicker();
  await press("New model");
  await settleFocus();
  expect(document.activeElement).toBe(trigger());
});

/** The segment named `label` in the radio group labelled `group`. */
const segment = (group: string, label: string) => {
  const radios = [...document.body.querySelectorAll('[role="radiogroup"]')].find(
    (item) => document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent === group,
  )!;
  return [...radios.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(
    (item) => item.textContent === label,
  )!;
};
const checked = (group: string) =>
  [...document.body.querySelectorAll('[role="radiogroup"]')]
    .find(
      (item) =>
        document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent === group,
    )!
    .querySelector('[aria-checked="true"]')?.textContent;

it("saves conversation reasoning and restores the saved value after an unsupported speed fails", async () => {
  vi.mocked(write)
    .mockResolvedValueOnce({ reasoning: "ultra", speed: "normal" })
    .mockRejectedValueOnce(new Error("Fast mode is unavailable for this model."));
  await render();
  await openPicker();
  await act(async () => segment("Reasoning", "Ultra").click());
  expect(write).toHaveBeenCalledWith("/bots/ranch/inference", { reasoning: "ultra" }, "PATCH");
  expect(checked("Reasoning")).toBe("Ultra");
  expect(document.body.querySelector(".model-popover")).not.toBeNull();
  await act(async () => segment("Speed", "Fast").click());
  expect(checked("Speed")).toBe("Normal");
  expect(document.body.textContent).toContain("Fast mode is unavailable");
  expect(document.activeElement).toBe(document.body.querySelector('[role="alert"]'));
});

it("offers Auto between Normal and Fast with its hint and saves it", async () => {
  vi.mocked(write).mockResolvedValueOnce({ reasoning: "high", speed: "auto" });
  await render();
  await openPicker();
  const speeds = [...document.body.querySelectorAll('[role="radiogroup"]')].find(
    (item) =>
      document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent === "Speed",
  )!;
  expect([...speeds.querySelectorAll('[role="radio"]')].map((item) => item.textContent)).toEqual([
    "Normal",
    "Auto",
    "Fast",
    "Ultrafast",
  ]);
  expect(document.body.textContent).toContain(
    "Auto uses Fast at the start of each reply, then Normal.",
  );
  await act(async () => segment("Speed", "Auto").click());
  expect(write).toHaveBeenCalledWith("/bots/ranch/inference", { speed: "auto" }, "PATCH");
  expect(checked("Speed")).toBe("Auto");
});

it("moves and saves reasoning with the arrow keys, keeping focus in the group while it saves", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(write).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render();
  await openPicker();
  const current = document.body.querySelector<HTMLButtonElement>(
    '[role="radiogroup"] [aria-checked="true"]',
  )!;
  expect(current.tabIndex).toBe(0);
  current.focus();
  await act(async () =>
    current.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
  );
  const next = current.nextElementSibling as HTMLButtonElement;
  expect(document.activeElement).toBe(next);
  expect(next.textContent).toBe("XHigh");
  expect(next.getAttribute("aria-label")).toBe("Extra high");
  expect(write).toHaveBeenCalledWith("/bots/ranch/inference", { reasoning: "xhigh" }, "PATCH");
  // While saving, arrows do nothing and focus stays where it is.
  await act(async () =>
    next.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
  );
  expect(write).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(next);
  await act(async () => finish({ reasoning: "xhigh", speed: "normal" }));
  expect(next.getAttribute("aria-checked")).toBe("true");
});

it("blocks expensive-model confirmation while inference settings are saving", async () => {
  vi.mocked(write).mockRejectedValueOnce(
    new ApiError("Use this model", 409, "MODEL_CONFIRMATION_REQUIRED", true),
  );
  await render();
  await openPicker();
  await press("New model");
  let finish!: (value: unknown) => void;
  vi.mocked(write).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await act(async () => segment("Reasoning", "Ultra").click());
  const confirm = [...document.body.querySelectorAll("button")].find(
    (button) => button.textContent === "Use this model",
  )!;
  expect(confirm.disabled).toBe(true);
  await act(async () => confirm.click());
  expect(write).toHaveBeenCalledTimes(2);
  await act(async () => finish({ reasoning: "ultra", speed: "normal" }));
  expect(confirm.disabled).toBe(false);
});

it("dismisses with Escape and restores trigger focus without saving", async () => {
  await render();
  await openPicker();
  const search = document.body.querySelector<HTMLInputElement>("input[type=search]")!;
  expect(document.activeElement).toBe(search);
  await act(async () =>
    search.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    ),
  );
  await settleFocus();
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(document.activeElement).toBe(trigger());
  expect(write).not.toHaveBeenCalled();
});

it("keeps favorite controls separate from model choices and does not save the assistant when starring", async () => {
  vi.mocked(write).mockResolvedValue({
    modelFavorites: [{ provider: "house", model: "new-model" }],
  });
  await render();
  await openPicker();
  const favorite = document.body.querySelector<HTMLButtonElement>(
    '[aria-label="Add New model to favorites"]',
  )!;
  await act(async () => favorite.click());
  expect(write).toHaveBeenCalledExactlyOnceWith(
    "/preferences/models",
    { modelFavorites: [{ provider: "house", model: "new-model" }] },
    "PUT",
  );
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
});

it("dismisses when another page control is pressed without saving", async () => {
  await render();
  await openPicker();
  const outside = document.createElement("button");
  outside.textContent = "Another action";
  container.append(outside);
  await act(async () => {
    outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    outside.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    outside.click();
  });
  await settleFocus();
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it("filters reasoning options and hides speed when the server reports per-model inference options", async () => {
  vi.mocked(api).mockImplementation(
    async <T>(path: string) =>
      (path.endsWith("/inference")
        ? {
            reasoning: "high",
            speed: "normal",
            options: {
              reasoning: ["low", "medium", "high", "max"],
              speed: ["normal"],
              defaultReasoning: "medium",
              defaultSpeed: "normal",
            },
          }
        : path === "/bots/ranch"
          ? bot
          : catalog) as T,
  );
  await render({ ...bot, modelName: "Claude Opus 5.5" });
  await openPicker();
  const groups = [...document.body.querySelectorAll('[role="radiogroup"]')].map(
    (item) => document.getElementById(item.getAttribute("aria-labelledby")!)?.textContent,
  );
  expect(groups).toEqual(["Reasoning"]);
  const reasoningLabels = [...document.body.querySelectorAll('[role="radio"]')].map(
    (item) => item.textContent,
  );
  expect(reasoningLabels).toEqual(["Low", "Med", "High", "Max"]);
  expect(document.body.textContent).toContain("Effort for Claude Opus 5.5.");
  expect(document.body.textContent).not.toContain("Auto uses Fast");
});

it("asks for confirmation when switching to a model on another harness and sends harness + credentialId", async () => {
  const crossCatalog: ModelCatalog = {
    provider: "google",
    model: "gemini-4-neon",
    harness: "antigravity",
    providers: [
      {
        id: "google",
        name: "Antigravity (Google)",
        harness: "antigravity",
        authenticated: true,
        connection: { state: "connected", accountId: "cred-agy" },
        models: [{ id: "gemini-4-neon", name: "Gemini 4 Neon", available: true }],
      },
      {
        id: "anthropic",
        name: "Anthropic",
        harness: "claude-code",
        authenticated: true,
        connection: { state: "connected", accountId: "cred-claude" },
        models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", available: true }],
      },
    ],
  };
  const agyBot: Bot = {
    ...bot,
    harness: "antigravity",
    provider: "google",
    model: "gemini-4-neon",
  };
  vi.mocked(api).mockImplementation(
    async <T>(path: string) =>
      (path.endsWith("/inference")
        ? { reasoning: "high", speed: "normal" }
        : path === "/bots/ranch"
          ? agyBot
          : crossCatalog) as T,
  );
  vi.mocked(write).mockResolvedValue({});
  await render(agyBot);
  await openPicker();
  const claudeChoice = [...document.body.querySelectorAll<HTMLButtonElement>(".model-choice")].find(
    (button) => button.textContent?.includes("Claude Opus 5.5"),
  )!;
  await act(async () => claudeChoice.click());
  expect(document.body.textContent).toContain("Switch to Claude Code?");
  expect(document.body.textContent).toContain("Starts a fresh session on Claude Code.");
  expect(write).not.toHaveBeenCalled();
  await press("Switch to Claude Code");
  expect(write).toHaveBeenCalledWith(
    "/bots/ranch",
    expect.objectContaining({
      harness: "claude-code",
      provider: "anthropic",
      model: "claude-opus-5-5",
      credentialId: "cred-claude",
    }),
    "PATCH",
  );
  expect(onSaved).toHaveBeenCalledOnce();
});

it("prefetches models and inference on mount, opens instantly from cache, silently refreshes, and keeps reasoning/speed above the model list", async () => {
  await render();
  expect(api).toHaveBeenCalledWith("/models?botId=ranch&scope=all");
  expect(api).toHaveBeenCalledWith("/bots/ranch/inference");

  // Keep the background refresh pending while opening the popover: cached data renders immediately.
  let finishRefresh!: (value: ModelCatalog) => void;
  vi.mocked(api).mockImplementation(<T>(path: string) => {
    if (path.startsWith("/models")) {
      return new Promise<T>((resolve) => {
        finishRefresh = resolve as (value: ModelCatalog) => void;
      });
    }
    return Promise.resolve(
      (path.endsWith("/inference") ? { reasoning: "high", speed: "normal" } : bot) as T,
    );
  });
  await openPicker();
  expect(document.body.textContent).toContain("Saved model");
  expect(document.body.textContent).not.toContain("Loading models");
  expect(document.body.textContent).not.toContain("Loading reasoning and speed");

  // Reasoning and speed controls appear above the model selector list (never buried at the bottom).
  const controls = document.body.querySelector(".inference-controls")!;
  const selector = document.body.querySelector(".model-selector")!;
  expect(controls).not.toBeNull();
  expect(selector).not.toBeNull();
  expect(
    Boolean(controls.compareDocumentPosition(selector) & Node.DOCUMENT_POSITION_FOLLOWING),
  ).toBe(true);

  // Silent background refresh updates the list seamlessly.
  await act(async () =>
    finishRefresh({
      ...catalog,
      providers: [
        {
          ...catalog.providers[0],
          models: [
            ...catalog.providers[0].models,
            { id: "silent-model", name: "Silent refreshed model", available: true },
          ],
        },
      ],
    }),
  );
  expect(document.body.textContent).toContain("Silent refreshed model");
});

it("resets settingsError and catalog when switching bot.id", async () => {
  vi.mocked(api).mockImplementation(async <T>(path: string) => {
    if (path === "/bots/ranch/inference") throw new Error("Ranch inference error");
    if (path === "/bots/kitchen/inference") return { reasoning: "medium", speed: "fast" } as T;
    if (path.includes("botId=kitchen")) {
      return {
        provider: "house",
        model: "kitchen-model",
        providers: [
          {
            id: "house",
            name: "House provider",
            authenticated: true,
            models: [{ id: "kitchen-model", name: "Kitchen model", available: true }],
          },
        ],
      } as T;
    }
    return (path === "/bots/ranch" ? bot : catalog) as T;
  });

  await render();
  await openPicker();
  expect(document.body.textContent).toContain("Ranch inference error");

  await render({ ...bot, id: "kitchen", name: "Kitchen", model: "kitchen-model" });
  await openPicker();
  expect(document.body.textContent).not.toContain("Ranch inference error");
  expect(document.body.textContent).toContain("Kitchen model");
});

it("guards rapid double-click changeSettings and save synchronously via busyRef", async () => {
  let resolvePatch!: (value: unknown) => void;
  vi.mocked(write).mockImplementation(
    () =>
      new Promise((resolve) => {
        resolvePatch = resolve;
      }),
  );

  await render();
  await openPicker();
  const ultra = segment("Reasoning", "Ultra");
  const max = segment("Reasoning", "Max");
  await act(async () => {
    // Fire two clicks synchronously in one tick before React commits settingsBusy
    ultra.click();
    max.click();
  });
  expect(
    vi.mocked(write).mock.calls.filter(([path]) => path === "/bots/ranch/inference"),
  ).toHaveLength(1);
  await act(async () => resolvePatch({ reasoning: "ultra", speed: "normal" }));

  // Now verify synchronous guard on save()
  let resolveDetail!: (value: unknown) => void;
  vi.mocked(api).mockImplementation(<T>(path: string) => {
    if (path === "/bots/ranch") {
      return new Promise<T>((resolve) => {
        resolveDetail = resolve as (value: unknown) => void;
      });
    }
    return Promise.resolve(
      (path.endsWith("/inference") ? { reasoning: "ultra", speed: "normal" } : catalog) as T,
    );
  });
  vi.mocked(write).mockResolvedValue({});
  const choice = [...document.body.querySelectorAll<HTMLButtonElement>(".model-choice")].find(
    (button) => button.textContent === "New model",
  )!;
  await act(async () => {
    choice.click();
    choice.click();
  });
  expect(vi.mocked(api).mock.calls.filter(([path]) => path === "/bots/ranch")).toHaveLength(1);
  await act(async () => resolveDetail(bot));
});

it("routes the Close button through the confirm/connectHarness guard", async () => {
  vi.mocked(write).mockRejectedValueOnce(
    new ApiError("This model is expensive.", 409, "MODEL_CONFIRMATION_REQUIRED", true),
  );
  await render();
  await openPicker();
  await press("New model");
  expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();

  // Clicking Close while confirmation dialog is open must NOT close the popover
  await act(async () => {
    document.body.querySelector<HTMLButtonElement>('[aria-label="Close model picker"]')!.click();
  });
  expect(document.body.querySelector(".model-popover")).not.toBeNull();
  expect(document.body.querySelector('[role="alertdialog"]')).not.toBeNull();
});
