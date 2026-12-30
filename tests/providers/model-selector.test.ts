// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { clearModelCache } from "../../src/app/model-cache";
import { ModelSelector } from "../../src/components/ModelSelector";
import { api, write } from "../../src/client-api";
import type { ModelCatalog } from "../../src/shared/types";
import { mountRoot, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async () =>
  (await import("../helpers/request-mock")).withRequest({ api: vi.fn(), write: vi.fn() }),
);
const catalog: ModelCatalog = {
  provider: "custom:house",
  model: "saved-model",
  providers: [
    {
      id: "house",
      name: "House provider",
      aliases: ["custom:house"],
      authenticated: true,
      models: [
        { id: "saved-model", name: "Saved model", available: true },
        { id: "new-model", name: "New model", available: true },
      ],
    },
    {
      id: "offline",
      name: "Offline provider",
      authenticated: false,
      models: [{ id: "offline-model", name: "Offline model", available: false }],
    },
  ],
};
let container: HTMLDivElement;
let root: Root;
const onChange = vi.fn(),
  onFavoritesSaved = vi.fn();
beforeEach(() => {
  clearModelCache();
  vi.clearAllMocks();
  vi.mocked(api).mockReset().mockResolvedValue(catalog);
  vi.mocked(write).mockReset();
  ({ container, root } = mountRoot());
});
const render = async (model = "saved-model") => {
  await act(async () =>
    root.render(
      createElement(ModelSelector, {
        value: { provider: "custom:house", model },
        profile: "shared",
        favorites: [],
        disabled: false,
        onChange,
        onFavoritesSaved,
      }),
    ),
  );
};
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find(
    (b) => (b.getAttribute("aria-label") || b.textContent?.trim()) === label,
  )!;

it("loads actual profile models, uses provider disclosures, preserves aliases and chooses available options", async () => {
  await render();
  expect(api).toHaveBeenCalledWith(
    "/models?botId=shared",
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(container.querySelectorAll("details.model-provider")).toHaveLength(2);
  const groups = container.querySelectorAll<HTMLDetailsElement>("details.model-provider");
  expect(groups[0]!.open).toBe(true);
  expect(groups[1]!.open).toBe(false);
  expect(button("Saved model").getAttribute("aria-pressed")).toBe("true");
  expect(button("Offline modelCheck provider credentials to use this model").disabled).toBe(true);
  await act(async () => button("New model").click());
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ provider: "house", model: "new-model" });
});

it("refreshes a loaded catalog without changing the saved choice or reopening a manually collapsed provider", async () => {
  await render();
  const selected = container.querySelector<HTMLDetailsElement>("details.model-provider")!;
  selected.open = false;
  let finish!: (value: ModelCatalog) => void;
  vi.mocked(api).mockImplementationOnce(
    () =>
      new Promise<ModelCatalog>((resolve) => {
        finish = resolve;
      }),
  );
  await act(async () => button("Refresh models").click());
  expect(button("Refresh models").disabled).toBe(true);
  expect(container.textContent).toContain("Loading models");
  await act(async () =>
    finish({
      ...catalog,
      providers: catalog.providers.map((provider) =>
        provider.id === "house"
          ? {
              ...provider,
              models: [
                ...provider.models,
                { id: "fresh-model", name: "Fresh model", available: true },
              ],
            }
          : provider,
      ),
    }),
  );
  expect(button("Fresh model")).toBeDefined();
  expect(selected.open).toBe(false);
  expect(button("Refresh models").disabled).toBe(false);
  expect(onChange).not.toHaveBeenCalled();
  expect(button("Saved model").getAttribute("aria-pressed")).toBe("true");
});

it("persists favorites separately from household preferences and reports failed writes without changing the favorite", async () => {
  await render();
  const favorite = container.querySelector<HTMLButtonElement>(
    '[aria-label="Add New model to favorites"]',
  )!;
  vi.mocked(write).mockRejectedValueOnce(new Error("Connection lost"));
  await act(async () => favorite.click());
  expect(favorite.getAttribute("aria-label")).toBe("Add New model to favorites");
  expect(container.textContent).toContain("Connection lost");
  expect(onFavoritesSaved).not.toHaveBeenCalled();
  vi.mocked(write).mockResolvedValueOnce({
    modelFavorites: [{ provider: "house", model: "new-model" }],
  });
  await act(async () => favorite.click());
  expect(write).toHaveBeenLastCalledWith(
    "/preferences/models",
    { modelFavorites: [{ provider: "house", model: "new-model" }] },
    "PUT",
  );
  expect(container.textContent).toContain("Favorites");
  expect(onFavoritesSaved).toHaveBeenCalledOnce();
  const remove = container.querySelector<HTMLButtonElement>(
    '[aria-label="Remove New model from favorites"]',
  )!;
  vi.mocked(write).mockResolvedValueOnce({ modelFavorites: [] });
  await act(async () => remove.click());
  expect(write).toHaveBeenLastCalledWith("/preferences/models", { modelFavorites: [] }, "PUT");
});

it("marks an alias favorite selected after choosing the canonical provider", async () => {
  await act(async () =>
    root.render(
      createElement(ModelSelector, {
        value: { provider: "house", model: "saved-model" },
        profile: "shared",
        favorites: [{ provider: "custom:house", model: "saved-model" }],
        disabled: false,
        onChange,
        onFavoritesSaved,
      }),
    ),
  );
  const selected = container.querySelectorAll('.model-choice[aria-pressed="true"]');
  expect(selected).toHaveLength(2);
  expect([...selected].every((row) => row.textContent?.includes("Saved model"))).toBe(true);
  vi.mocked(write).mockResolvedValueOnce({ modelFavorites: [] });
  await act(async () =>
    container
      .querySelector<HTMLButtonElement>('[aria-label="Remove Saved model from favorites"]')!
      .click(),
  );
  expect(write).toHaveBeenCalledExactlyOnceWith(
    "/preferences/models",
    { modelFavorites: [] },
    "PUT",
  );
  expect(onChange).not.toHaveBeenCalled();
});

it("filters provider groups by search and shows an empty search result", async () => {
  await render();
  const status = container.querySelector('[role="status"]');
  const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await typeInto(input, "new model");
  expect(container.querySelectorAll("details.model-provider")).toHaveLength(1);
  expect(container.querySelector("details.model-provider")?.hasAttribute("open")).toBe(true);
  expect(button("New model")).toBeDefined();
  await typeInto(input, "missing");
  expect(container.textContent).toContain("No models match your search.");
  expect(container.querySelector('[role="status"]')).toBe(status);
  expect(status?.textContent).toBe("No models match your search.");
});

it("keeps a saved model after a catalog failure and retries without replacing the selection", async () => {
  vi.mocked(api).mockRejectedValueOnce(new Error("The server is unavailable"));
  await render("retired-model");
  expect(container.textContent).toContain("retired-model");
  expect(container.textContent).toContain("The server is unavailable");
  await act(async () => button("Retry loading models").click());
  expect(container.textContent).toContain("Your saved model is kept");
  expect(onChange).not.toHaveBeenCalled();
});

it("matches search across model IDs, provider aliases, and multi-term queries, and resyncs favorites prop", async () => {
  await act(async () =>
    root.render(
      createElement(ModelSelector, {
        value: { provider: "custom:house", model: "saved-model" },
        profile: "shared",
        favorites: [],
        disabled: false,
        onChange,
        onFavoritesSaved,
      }),
    ),
  );
  const input = container.querySelector<HTMLInputElement>('input[type="search"]')!;
  await typeInto(input, "custom:house new-model");
  expect(button("New model")).toBeDefined();
  await typeInto(input, "");

  // Prop favorites update re-syncs local favorites view.
  await act(async () =>
    root.render(
      createElement(ModelSelector, {
        value: { provider: "custom:house", model: "saved-model" },
        profile: "shared",
        favorites: [{ provider: "house", model: "new-model" }],
        disabled: false,
        onChange,
        onFavoritesSaved,
      }),
    ),
  );
  expect(container.textContent).toContain("Favorites");
});

it("shows inline Connect buttons for disconnected Codex and Claude providers and filters by provider pills", async () => {
  const onConnectProvider = vi.fn();
  vi.mocked(api).mockResolvedValueOnce({
    provider: "codex",
    model: "gpt-6.2-sol",
    providers: [
      {
        id: "codex",
        name: "Codex",
        harness: "codex",
        authenticated: false,
        connection: { state: "needs_account", sources: ["cli_login", "stored_key"] },
        models: [
          {
            id: "gpt-6.2-sol",
            name: "GPT-6.2 Sol",
            available: false,
            unavailableReason: "Connect Codex to use this model",
          },
        ],
      },
      {
        id: "anthropic",
        name: "Anthropic",
        harness: "claude-code",
        authenticated: true,
        connection: { state: "connected", accountLabel: "nic@example.com" },
        models: [{ id: "claude-opus-5-5", name: "Claude Opus 5.5", available: true }],
      },
    ],
  });
  await act(async () =>
    root.render(
      createElement(ModelSelector, {
        value: { provider: "anthropic", model: "claude-opus-5-5", harness: "claude-code" },
        scope: "all",
        favorites: [],
        disabled: false,
        onChange,
        onFavoritesSaved,
        onConnectProvider,
      }),
    ),
  );
  expect(container.querySelectorAll(".model-provider-pill")).toHaveLength(3);
  await act(async () => button("Connect Codex").click());
  expect(onConnectProvider).toHaveBeenCalledWith(
    "codex",
    expect.objectContaining({ id: "codex", harness: "codex" }),
  );
  // Clicking Claude Code pill filters to Claude Code only.
  await act(async () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>(".model-provider-pill"))
      .find((pill) => pill.textContent?.includes("Claude Code"))!
      .click(),
  );
  expect(container.querySelectorAll("details.model-provider")).toHaveLength(1);
});

it("skips models inside closed provider disclosures when navigating with ArrowDown and ArrowUp", async () => {
  vi.mocked(api).mockResolvedValueOnce({
    provider: "first",
    model: "m1",
    providers: [
      {
        id: "first",
        name: "First provider",
        authenticated: true,
        models: [{ id: "m1", name: "First model", available: true }],
      },
      {
        id: "middle",
        name: "Middle provider",
        authenticated: true,
        models: [{ id: "m2", name: "Hidden middle model", available: true }],
      },
      {
        id: "last",
        name: "Last provider",
        authenticated: true,
        models: [{ id: "m3", name: "Last model", available: true }],
      },
    ],
  });
  await act(async () =>
    root.render(
      createElement(ModelSelector, {
        value: { provider: "first", model: "m1" },
        profile: "shared",
        favorites: [],
        disabled: false,
        onChange,
        onFavoritesSaved,
      }),
    ),
  );
  const picker = container.querySelector<HTMLDetailsElement>("details.model-picker")!;
  picker.open = true;
  const groups = container.querySelectorAll<HTMLDetailsElement>("details.model-provider");
  expect(groups).toHaveLength(3);
  // Open first and last providers; keep middle closed.
  groups[0]!.open = true;
  groups[1]!.open = false;
  groups[2]!.open = true;

  const firstChoice = button("First model");
  const lastChoice = button("Last model");
  firstChoice.focus();
  await act(async () => {
    firstChoice.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  expect(document.activeElement).toBe(lastChoice);

  await act(async () => {
    lastChoice.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
  });
  expect(document.activeElement).toBe(firstChoice);
});
