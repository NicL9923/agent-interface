// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearModelCache } from "../../src/app/model-cache";
import { api } from "../../src/client-api";
import { foldOlderModels, modelLineage } from "../../src/components/model-folding";
import { ModelSelector } from "../../src/components/ModelSelector";
import type { ModelCatalog, ModelChoice } from "../../src/shared/types";
import { mountRoot, typeInto, type Mount } from "../ui-harness";

vi.mock("../../src/client-api", async () =>
  (await import("../helpers/request-mock")).withRequest({ api: vi.fn(), write: vi.fn() }),
);

const ids = (models: { id: string }[]) => models.map((model) => model.id);
const models = (...list: string[]) => list.map((id) => ({ id }));

describe("model lineage", () => {
  it.each([
    ["claude-opus-4-5", "claude-opus", [4, 5]],
    ["claude-3-opus-20240229", "claude-opus", [3]],
    ["claude-3-5-sonnet-latest", "claude-sonnet", [3, 5]],
    ["anthropic/claude-sonnet-4", "claude-sonnet", [4]],
    ["gpt-5.1-codex-max", "gpt-codex-max", [5, 1]],
    ["gpt-4o-mini", "gpt-o-mini", [4]],
    ["o3", "o", [3]],
    ["o4-mini", "o-mini", [4]],
    ["gemini-3-pro-preview", "gemini-pro", [3]],
    ["gpt-4-0613", "gpt", [4]],
    ["gpt-4-32k", "gpt-32k", [4]],
    ["gpt-5-2025-08-07", "gpt", [5]],
    ["llama-3.1-70b", "llama-70b", [3, 1]],
    ["default", "default", []],
  ])("reads %s as the %s line at %j", (id, line, version) => {
    expect(modelLineage(id)).toEqual({ line, version });
  });
});

describe("folding older models", () => {
  it("folds a model when its provider lists a newer version of the same line, keeping catalog order", () => {
    const { primary, older } = foldOlderModels(
      models(
        "claude-sonnet-4",
        "claude-opus-4-5",
        "claude-3-5-sonnet-20241022",
        "claude-sonnet-4-5",
        "claude-opus-4-1",
        "claude-haiku-4-5",
      ),
    );
    expect(ids(primary)).toEqual(["claude-opus-4-5", "claude-sonnet-4-5", "claude-haiku-4-5"]);
    expect(ids(older)).toEqual([
      "claude-sonnet-4",
      "claude-3-5-sonnet-20241022",
      "claude-opus-4-1",
    ]);
  });

  it("keeps different lines apart, and never folds a model without a version or a snapshot of the newest", () => {
    const { older } = foldOlderModels(
      models("gpt-5", "gpt-5-mini", "gpt-4.1", "gpt-4o", "gpt-5-2025-08-07", "default", "sonnet"),
    );
    expect(ids(older)).toEqual(["gpt-4.1"]);
  });

  it("never folds a model the caller keeps, such as a favorite", () => {
    const { primary, older } = foldOlderModels(
      models("o3", "o4-mini", "o3-mini"),
      (model) => model.id === "o3-mini",
    );
    expect(ids(primary)).toEqual(["o3", "o4-mini", "o3-mini"]);
    expect(older).toEqual([]);
  });
});

describe("the model picker's Show more", () => {
  const catalog: ModelCatalog = {
    provider: "anthropic",
    model: "claude-opus-4-5",
    providers: [
      {
        id: "anthropic",
        name: "Anthropic",
        authenticated: true,
        models: [
          { id: "claude-opus-4-5", name: "Claude Opus 4.5", available: true },
          { id: "claude-sonnet-4-5", name: "Claude Sonnet 4.5", available: true },
          { id: "claude-opus-4-1", name: "Claude Opus 4.1", available: true },
          { id: "claude-sonnet-4", name: "Claude Sonnet 4", available: true },
          { id: "claude-3-5-haiku", name: "Claude Haiku 3.5", available: true },
        ],
      },
      {
        id: "house",
        name: "House",
        authenticated: true,
        models: [{ id: "house-model", name: "House model", available: true }],
      },
    ],
  };
  let mount: Mount;
  beforeEach(() => {
    clearModelCache();
    vi.mocked(api).mockReset().mockResolvedValue(catalog);
    mount = mountRoot();
  });
  const render = (model: string, favorites: ModelChoice[] = []) =>
    act(async () =>
      mount.root.render(
        createElement(ModelSelector, {
          inline: true,
          value: { provider: model.startsWith("house") ? "house" : "anthropic", model },
          favorites,
          disabled: false,
          onChange: vi.fn(),
          onFavoritesSaved: vi.fn(),
        }),
      ),
    );
  const provider = (name: string) =>
    [...mount.container.querySelectorAll<HTMLDetailsElement>("details.model-provider")].find(
      (details) => details.querySelector("summary")?.textContent?.includes(name),
    )!;
  const listed = (name = "Anthropic") =>
    [...provider(name).querySelectorAll(".model-choice .model-name")].map(
      (node) => node.textContent,
    );
  const toggle = () => provider("Anthropic").querySelector<HTMLButtonElement>(".model-fold-toggle");

  it("lists the newest of each line, and Show more reveals the older ones until Show less", async () => {
    await render("claude-opus-4-5");
    // Haiku 3.5 is the newest haiku listed, so it stays up front.
    expect(listed()).toEqual(["Claude Opus 4.5", "Claude Sonnet 4.5", "Claude Haiku 3.5"]);
    expect(toggle()!.textContent).toBe("Show more (2)");
    expect(toggle()!.getAttribute("aria-expanded")).toBe("false");
    // The provider's count is still every model it has.
    expect(provider("Anthropic").querySelector("summary small")?.textContent).toBe("5");
    // A provider with nothing older has no toggle.
    expect(provider("House").querySelector(".model-fold-toggle")).toBeNull();

    await act(async () => toggle()!.click());
    expect(listed()).toEqual([
      "Claude Opus 4.5",
      "Claude Sonnet 4.5",
      "Claude Haiku 3.5",
      "Claude Opus 4.1",
      "Claude Sonnet 4",
    ]);
    expect(toggle()!.textContent).toBe("Show less");
    expect(toggle()!.getAttribute("aria-expanded")).toBe("true");
    await act(async () => toggle()!.click());
    expect(listed()).toEqual(["Claude Opus 4.5", "Claude Sonnet 4.5", "Claude Haiku 3.5"]);
  });

  it("lists everything while searching", async () => {
    await render("claude-opus-4-5");
    const search = mount.container.querySelector<HTMLInputElement>("input[type=search]")!;
    await typeInto(search, "sonnet");
    expect(listed()).toEqual(["Claude Sonnet 4.5", "Claude Sonnet 4"]);
    expect(toggle()).toBeNull();
    await typeInto(search, "");
    expect(listed()).toEqual(["Claude Opus 4.5", "Claude Sonnet 4.5", "Claude Haiku 3.5"]);
  });

  it("opens the fold when the chosen model is an older one, so it is never hidden", async () => {
    await render("claude-opus-4-1");
    expect(listed()).toContain("Claude Opus 4.1");
    expect(listed()).toHaveLength(5);
    expect(toggle()).toBeNull();
    const chosen = [...provider("Anthropic").querySelectorAll(".model-choice")].find(
      (choice) => choice.getAttribute("aria-pressed") === "true",
    );
    expect(chosen?.textContent).toContain("Claude Opus 4.1");
  });

  it("keeps a favorite older model up front, in the provider and in Favorites", async () => {
    await render("claude-opus-4-5", [{ provider: "anthropic", model: "claude-sonnet-4" }]);
    expect(listed()).toEqual([
      "Claude Opus 4.5",
      "Claude Sonnet 4.5",
      "Claude Sonnet 4",
      "Claude Haiku 3.5",
    ]);
    expect(toggle()!.textContent).toBe("Show more (1)");
    expect(mount.container.querySelector(".model-favorites")?.textContent).toContain(
      "Claude Sonnet 4",
    );
  });
});
