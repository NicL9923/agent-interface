// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it } from "vitest";
import { AvatarEditor } from "../../src/components/AvatarEditor";
import { stateLabels } from "../../src/components/Avatar";
import { avatarPresets } from "../../src/components/avatar-presets";
import { CreateBotLookStep } from "../../src/app/bot-settings/CreateBotSteps";
import { ProfileSection } from "../../src/app/bot-settings/ProfileSection";
import type { BotForm } from "../../src/app/harness";
import { mountRoot, renderedProps, stubMatchMedia, typeInto } from "../ui-harness";
import { bot, bootstrap } from "../helpers/bot-settings-harness";
import { avatarShapeGroups, type Avatar } from "../../src/shared/types";

let container: HTMLDivElement;
let root: Root;
let current: Avatar;
let compactPreview = false;

const editor = () =>
  createElement(AvatarEditor, {
    avatar: current,
    compactPreview,
    // Runs inside the act scope of the click that changed the avatar, so it must not open another.
    onChange: (next: Avatar) => {
      current = next;
      root.render(editor());
    },
    portraitControls: createElement("p", null, "Portrait controls"),
  });

const render = () => act(async () => root.render(editor()));

const fieldsetByLegend = (legend: string): HTMLFieldSetElement => {
  const match = Array.from(container.querySelectorAll("fieldset")).find(
    (fieldset) => fieldset.querySelector(":scope > legend")?.textContent?.trim() === legend,
  );
  expect(match, `fieldset "${legend}"`).toBeTruthy();
  return match!;
};

const choose = async (label: string, scope: ParentNode = container) => {
  const input = Array.from(scope.querySelectorAll("label"))
    .find((element) => element.textContent?.trim() === label)
    ?.querySelector("input");
  expect(input, label).toBeTruthy();
  await act(async () => input!.click());
};

const chooseIn = (legend: string, label: string) => choose(label, fieldsetByLegend(legend));

const clickButton = async (label: string, scope: ParentNode = container) => {
  const button = Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(
    (item) =>
      item.textContent?.trim() === label || item.getAttribute("aria-label")?.trim() === label,
  );
  expect(button, `button "${label}"`).toBeTruthy();
  await act(async () => button!.click());
  return button!;
};

const setInputValue = async (input: HTMLInputElement, value: string) => {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!;
  await act(async () => {
    descriptor.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

beforeEach(async () => {
  compactPreview = false;
  current = {
    mode: "geometric",
    shape: "hex",
    color: "#FF309B",
    eyes: "visor",
    accessory: "hat",
    eyeWidth: 1.2,
  };
  ({ container, root } = mountRoot());
  await render();
});

describe("avatar editor", () => {
  it("brings a seasonal shape in its own color and keeps every other choice", async () => {
    await clickButton("Seasonal");
    await choose("Pumpkin");
    expect(current).toEqual({
      mode: "geometric",
      shape: "pumpkin",
      color: "#FF6700",
      eyes: "visor",
      accessory: "hat",
      eyeWidth: 1.2,
    });
  });

  it("offers every other shape in the color already chosen", async () => {
    // The names with two words and the acronym are the ones a derived label could get wrong.
    for (const [tab, label, shape] of [
      ["Objects", "Watering can", "watering-can"],
      ["Creatures", "TARS", "tars"],
      ["Creatures", "Rocky", "rocky"],
    ] as const) {
      await clickButton(tab);
      await choose(label);
      expect(current).toMatchObject({ mode: "geometric", shape, color: "#FF309B", eyes: "visor" });
    }
  });

  it("restores the drawn character after trying a portrait", async () => {
    const drawn = current;
    await choose("Portrait");
    expect(current.mode).toBe("portrait");
    expect(container.textContent).toContain("Portrait controls");
    await choose("Character");
    expect(current).toEqual(drawn);
  });

  it("restores a saved portrait after trying a drawn style", async () => {
    current = { mode: "portrait", src: "/api/files/portrait", origin: "uploaded" };
    await render();
    await choose("Character");
    await choose("Portrait");
    expect(current).toEqual({ mode: "portrait", src: "/api/files/portrait", origin: "uploaded" });
  });

  it("preserves prior edits across all three modes (Character, Wisp, and Portrait)", async () => {
    current = { mode: "portrait", src: "/api/files/saved-portrait", origin: "uploaded" };
    await render();

    await choose("Character");
    await chooseIn("Shape", "Drop");
    await chooseIn("Finish", "Soft 3D");
    const editedCharacter = current;

    await choose("Wisp");
    expect(current).toMatchObject({ mode: "wisp", variant: "loop" });
    await chooseIn("Variant", "Orbit");
    await chooseIn("Stroke style", "Sketch");
    const editedWisp = current;

    await choose("Portrait");
    expect(current).toEqual({
      mode: "portrait",
      src: "/api/files/saved-portrait",
      origin: "uploaded",
    });

    await choose("Character");
    expect(current).toEqual(editedCharacter);

    await choose("Wisp");
    expect(current).toEqual(editedWisp);
  });

  it("updates the chosen shape and resets eye tuning", async () => {
    await choose("Drop");
    expect(current).toMatchObject({ shape: "drop" });
    const reset = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Reset eyes",
    )!;
    await act(async () => reset.click());
    expect(current).toMatchObject({ eyeWidth: undefined });
  });

  it("previews states without changing the saved avatar", async () => {
    const before = current;
    const working = Array.from(container.querySelectorAll("button")).find(
      (button) => button.textContent === "Working",
    )!;
    await act(async () => working.click());
    expect(working.getAttribute("aria-pressed")).toBe("true");
    expect(current).toBe(before);
  });

  it("names each eye tuning slider even though the label contains an output", () => {
    for (const range of container.querySelectorAll<HTMLInputElement>('input[type="range"]')) {
      expect(range.labels?.length).toBe(1);
      expect(range.labels![0]!.control).toBe(range);
      expect(range.labels![0]!.textContent).toMatch(/Eye (width|height|spacing)/);
    }
  });

  it("organizes shapes into accessible category tabs and syncs the active tab with the chosen shape", async () => {
    const tablist = container.querySelector('[role="tablist"][aria-label="Shape categories"]')!;
    const tabs = Array.from(tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      "Classic",
      "Objects",
      "Creatures",
      "Seasonal",
    ]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");

    const panelFor = (tab: HTMLButtonElement) =>
      container.querySelector<HTMLElement>(`#${CSS.escape(tab.getAttribute("aria-controls")!)}`)!;
    expect(panelFor(tabs[0]!).hidden).toBe(false);
    expect(panelFor(tabs[1]!).hidden).toBe(true);

    // Click tab switches visible panel
    await act(async () => tabs[2]!.click());
    expect(tabs[2]!.getAttribute("aria-selected")).toBe("true");
    expect(panelFor(tabs[2]!).hidden).toBe(false);
    expect(panelFor(tabs[0]!).hidden).toBe(true);

    // Keyboard ArrowRight advances tab to Seasonal and wraps back to Classic
    await act(async () => {
      tabs[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(tabs[3]!.getAttribute("aria-selected")).toBe("true");
    expect(panelFor(tabs[3]!).hidden).toBe(false);

    // Selecting a preset whose shape lives in Objects automatically syncs the tab to Objects
    const spaceRanger = avatarPresets.find((preset) => preset.id === "space-ranger")!;
    await clickButton(spaceRanger.name);
    expect(current).toEqual(spaceRanger.avatar);
    expect(tabs[1]!.getAttribute("aria-selected")).toBe("true");
    expect(panelFor(tabs[1]!).hidden).toBe(false);
  });

  it("applies presets across Character and Wisp modes and supports Surprise me", async () => {
    const originalCharacter = current;

    // Applying a Wisp preset switches to wisp mode cleanly
    const starlight = avatarPresets.find((preset) => preset.id === "starlight-orbit")!;
    const presetButton = await clickButton(starlight.name);
    expect(current).toEqual(starlight.avatar);
    expect(presetButton.getAttribute("aria-pressed")).toBe("true");

    // Surprise me in Wisp mode keeps wisp mode with valid variant & seed
    await clickButton("Surprise me");
    expect(current.mode).toBe("wisp");
    if (current.mode === "wisp") {
      expect(current.seed).toBeGreaterThanOrEqual(0);
      expect(current.seed).toBeLessThanOrEqual(999);
    }

    // Switching back to Character restores the earlier character edits
    await choose("Character");
    expect(current).toEqual(originalCharacter);

    // Surprise me in Character mode keeps geometric mode and syncs the active shape tab
    await clickButton("Surprise me");
    expect(current.mode).toBe("geometric");
    if (current.mode === "geometric") {
      const expectedGroup = (
        Object.entries(avatarShapeGroups) as [string, readonly string[]][]
      ).find(([, shapes]) =>
        shapes.includes(current.mode === "geometric" ? current.shape : ""),
      )![0];
      const activeTab = container.querySelector<HTMLButtonElement>(
        '[role="tablist"] [role="tab"][aria-selected="true"]',
      )!;
      expect(activeTab.textContent?.trim().toLowerCase()).toBe(expectedGroup);
    }

    // Quick start is hidden in Portrait mode
    await choose("Portrait");
    expect(container.querySelector('[aria-label="Avatar presets"]')).toBeNull();
  });

  it("customizes all Wisp controls including variant, ink auto/custom, stroke, core, seed shuffle, eyes, and vibe", async () => {
    await choose("Wisp");
    expect(current).toMatchObject({
      mode: "wisp",
      variant: "loop",
      strokeStyle: "smooth",
      seed: 12,
    });

    await chooseIn("Variant", "Spirit");
    await chooseIn("Stroke style", "Dotted");
    await chooseIn("Core style", "Ring");
    await chooseIn("Eyes", "Spark");
    await chooseIn("Motion vibe", "Energetic");
    expect(current).toMatchObject({
      mode: "wisp",
      variant: "spirit",
      strokeStyle: "dotted",
      coreStyle: "ring",
      eyes: "spark",
      vibe: "energetic",
    });

    // Ink color swatches (Charcoal, Cobalt), custom ink, and Auto reset
    const colorField = fieldsetByLegend("Color");
    expect(colorField.querySelector('input[aria-label="Terracotta"]')).not.toBeNull();
    expect(colorField.querySelector('input[aria-label="Blue"]')).not.toBeNull();
    expect(colorField.querySelector('input[aria-label*="Color #"]')).toBeNull();

    const inkField = fieldsetByLegend("Ink color");
    const charcoalInput = inkField.querySelector<HTMLInputElement>(
      'input[aria-label="Ink color Charcoal"]',
    )!;
    await act(async () => charcoalInput.click());
    expect(current).toMatchObject({ mode: "wisp", inkColor: "#141413" });

    const cobaltInput = inkField.querySelector<HTMLInputElement>(
      'input[aria-label="Ink color Cobalt"]',
    )!;
    await act(async () => cobaltInput.click());
    expect(current).toMatchObject({ mode: "wisp", inkColor: "#1084FE" });

    const customInk = inkField.querySelector<HTMLInputElement>('input[type="color"]')!;
    await setInputValue(customInk, "#123456");
    expect(current).toMatchObject({ mode: "wisp", inkColor: "#123456" });

    const autoInk = await clickButton("Auto ink color", inkField);
    expect(current).toMatchObject({ mode: "wisp", inkColor: undefined });
    expect(autoInk.getAttribute("aria-pressed")).toBe("true");

    // Seed shuffle increments by 37 mod 1000 and updates readout
    await clickButton("Shuffle variation");
    expect(current).toMatchObject({ mode: "wisp", seed: 49 });
    expect(container.querySelector('output[aria-label="Variation seed"]')?.textContent).toBe("#49");

    // Seed slider sets seed directly and Shuffle wraps past 999 cleanly
    const seedSlider =
      fieldsetByLegend("Variation").querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(seedSlider.labels?.length).toBe(1);
    await setInputValue(seedSlider, "980");
    expect(current).toMatchObject({ mode: "wisp", seed: 980 });
    await clickButton("Shuffle variation");
    expect(current).toMatchObject({ mode: "wisp", seed: 17 });
  });

  it("customizes Character finish, pattern, accent/eye colors, eyes, mouth, flair, and vibe", async () => {
    await chooseIn("Finish", "Grain");
    await chooseIn("Pattern", "Blush");
    await chooseIn("Eyes", "Pixel");
    await chooseIn("Mouth", "Mustache");
    await chooseIn("Flair", "Halo ring");
    await chooseIn("Motion vibe", "Calm");

    expect(current).toMatchObject({
      mode: "geometric",
      finish: "grain",
      pattern: "blush",
      eyes: "pixel",
      mouth: "mustache",
      flair: "halo-ring",
      vibe: "calm",
    });

    // Accent color override and Auto reset
    const accentGroup = container.querySelector('[role="group"][aria-label="Accent color"]')!;
    const accentPicker = accentGroup.querySelector<HTMLInputElement>('input[type="color"]')!;
    await setInputValue(accentPicker, "#abcdef");
    expect(current).toMatchObject({ accentColor: "#abcdef" });
    await clickButton("Auto accent color", accentGroup);
    expect(current).toMatchObject({ accentColor: undefined });

    // Eye color override and Auto reset
    const eyeColorGroup = container.querySelector('[role="group"][aria-label="Eye color"]')!;
    const eyePicker = eyeColorGroup.querySelector<HTMLInputElement>('input[type="color"]')!;
    await setInputValue(eyePicker, "#224466");
    expect(current).toMatchObject({ eyeColor: "#224466" });
    await clickButton("Auto eye color", eyeColorGroup);
    expect(current).toMatchObject({ eyeColor: undefined });
  });

  it("layers simultaneous headwear and eyewear while syncing legacy accessory", async () => {
    // Starts with legacy { accessory: "hat" } -> headwear is "hat", eyewear is "none".
    const headwearField = fieldsetByLegend("Headwear");
    const eyewearField = fieldsetByLegend("Eyewear");
    expect(
      Array.from(headwearField.querySelectorAll("label"))
        .find((item) => item.textContent?.trim() === "Cowboy hat")!
        .querySelector<HTMLInputElement>("input")!.checked,
    ).toBe(true);

    // Adding Glasses preserves cowboy hat and keeps legacy accessory = "hat"
    await chooseIn("Eyewear", "Glasses");
    expect(current).toMatchObject({
      headwear: "hat",
      eyewear: "glasses",
      accessory: "hat",
    });

    // Switching headwear to Beanie while Glasses are on syncs legacy accessory = "glasses"
    await chooseIn("Headwear", "Beanie");
    expect(current).toMatchObject({
      headwear: "beanie",
      eyewear: "glasses",
      accessory: "glasses",
    });

    // Switching eyewear to Star shades leaves neither legacy hat nor legacy glasses -> accessory = "none"
    await chooseIn("Eyewear", "Star shades");
    expect(current).toMatchObject({
      headwear: "beanie",
      eyewear: "star-glasses",
      accessory: "none",
    });

    // Legacy glasses-only avatar preserves eyewear when headwear is added
    current = {
      mode: "geometric",
      shape: "blob",
      color: "#1084FE",
      eyes: "oval",
      accessory: "glasses",
    };
    await render();
    expect(
      Array.from(eyewearField.querySelectorAll("label"))
        .find((item) => item.textContent?.trim() === "Glasses")!
        .querySelector<HTMLInputElement>("input")!.checked,
    ).toBe(true);

    await chooseIn("Headwear", "Crown");
    expect(current).toMatchObject({
      headwear: "crown",
      eyewear: "glasses",
      accessory: "glasses",
    });
  });

  it("shows working tool prop controls only in working preview for drawn modes", async () => {
    const before = current;
    const stage = container.querySelector(".avatar-stage")!;
    // Under the test harness's default reduced-motion preference, the stage stays a plain image.
    expect(stage.querySelector('[data-interactive="true"]')).toBeNull();
    // With motion enabled, a freshly mounted drawn stage avatar exposes interactive tap-to-boop.
    stubMatchMedia(() => false);
    await act(async () => root.unmount());
    await render();
    const stageWithMotion = container.querySelector(".avatar-stage")!;
    expect(stageWithMotion.querySelector('[data-interactive="true"]')).toBeTruthy();
    expect(container.querySelector('[aria-label="Tool prop"]')).toBeNull();

    await clickButton("Working");
    const propGroup = container.querySelector('[aria-label="Tool prop"]')!;
    expect(propGroup).toBeTruthy();

    const searchBtn = await clickButton("Search", propGroup);
    expect(searchBtn.getAttribute("aria-pressed")).toBe("true");
    expect(stageWithMotion.querySelector('[data-prop="search"]')).toBeTruthy();
    expect(current).toBe(before);

    // Hides when leaving working state
    await clickButton(stateLabels.idle);
    expect(container.querySelector('[aria-label="Tool prop"]')).toBeNull();
    expect(stageWithMotion.querySelector("[data-prop]")).toBeNull();

    // Compact preview also exposes the Tool prop select when Working
    compactPreview = true;
    await render();
    const stateSelect = container.querySelector<HTMLSelectElement>("select")!;
    await act(async () => {
      stateSelect.value = "working";
      stateSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const selects = Array.from(container.querySelectorAll<HTMLSelectElement>("select"));
    expect(selects).toHaveLength(2);
    expect(selects[1]!.labels?.[0]?.textContent).toContain("Tool prop");
    await act(async () => {
      selects[1]!.value = "computer";
      selects[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(selects[1]!.value).toBe("computer");
    expect(container.querySelector('.avatar-stage [data-prop="computer"]')).toBeTruthy();
    expect(current).toBe(before);

    // Switching to Portrait hides tool prop select and removes interactive boop affordance
    await choose("Portrait");
    expect(container.querySelectorAll("select")).toHaveLength(1);
    expect(container.querySelector('.avatar-stage [data-interactive="true"]')).toBeNull();
  });

  it("renders shape tiles only in the active category panel while keeping empty panels for aria-controls", async () => {
    const tabs = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]'),
    );
    const panelFor = (tab: HTMLButtonElement) =>
      container.querySelector<HTMLElement>(`#${CSS.escape(tab.getAttribute("aria-controls")!)}`)!;

    expect(panelFor(tabs[0]!).querySelectorAll(".avatar-wrap").length).toBe(
      avatarShapeGroups.classic.length,
    );
    for (const tab of tabs.slice(1)) {
      const panel = panelFor(tab);
      expect(panel.hidden).toBe(true);
      expect(panel.querySelectorAll(".avatar-wrap")).toHaveLength(0);
    }

    await act(async () => {
      tabs[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(panelFor(tabs[0]!).querySelectorAll(".avatar-wrap")).toHaveLength(0);
    expect(panelFor(tabs[1]!).querySelectorAll(".avatar-wrap").length).toBe(
      avatarShapeGroups.objects.length,
    );
  });

  it("skips re-rendering avatar option tiles when typing a name in Profile or Create assistant", async () => {
    const initialForm: BotForm = {
      name: "Ranch",
      description: "",
      instructions: "",
      shared: false,
      model: "test",
      provider: "",
      enabledMcpServers: [],
    };

    const optionTiles = (scope: ParentNode) =>
      Array.from(scope.querySelectorAll(".avatar-editor .avatar-wrap")).filter(
        (node) => !node.closest(".avatar-stage"),
      );

    function ProfileHost() {
      const [form, setForm] = useState(initialForm);
      const [avatar, setAvatar] = useState<Avatar>(current);
      return createElement(ProfileSection, {
        existing: bot,
        savedName: bot.name,
        form,
        setForm,
        avatar,
        setAvatar,
        busy: false,
        bootstrap,
        unavailableConfig: null,
        unavailableUploads: null,
        onSubmit: (event) => event.preventDefault(),
        onUploadPortrait: () => {},
        onVoiceSaved: () => {},
        onDelete: () => {},
      });
    }

    const profileMount = mountRoot();
    await profileMount.render(createElement(ProfileHost));
    const profileTiles = optionTiles(profileMount.container);
    expect(profileTiles.length).toBeGreaterThan(50);
    const profileBefore = profileTiles.map((tile) => renderedProps(tile));
    await typeInto(
      profileMount.container.querySelector<HTMLInputElement>("#assistant-name")!,
      "Ranchh",
    );
    const profileChanged = profileTiles.filter(
      (tile, index) => renderedProps(tile) !== profileBefore[index],
    ).length;
    expect(profileChanged).toBe(0);

    function CreateHost() {
      const [form, setForm] = useState(initialForm);
      const [avatar, setAvatar] = useState<Avatar>(current);
      return createElement(CreateBotLookStep, {
        form,
        setForm,
        avatar,
        setAvatar,
        bootstrap,
        unavailable: null,
        setError: () => {},
        onNext: () => {},
        focusNameInput: () => {},
      });
    }

    const createMount = mountRoot();
    await createMount.render(createElement(CreateHost));
    const createTiles = optionTiles(createMount.container);
    expect(createTiles.length).toBeGreaterThan(50);
    const createBefore = createTiles.map((tile) => renderedProps(tile));
    await typeInto(
      createMount.container.querySelector<HTMLInputElement>("#create-name")!,
      "Ranchh",
    );
    const createChanged = createTiles.filter(
      (tile, index) => renderedProps(tile) !== createBefore[index],
    ).length;
    expect(createChanged).toBe(0);
  });
});
