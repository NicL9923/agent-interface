// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { BotSettings } from "../../src/BotSettings";
import { api, ApiError, write } from "../../src/client-api";
import { defaultPreferences } from "../../src/shared/types";
import type { Bootstrap, Bot } from "../../src/shared/types";
import { bot, bootstrap, createBotSettingsHarness } from "../helpers/bot-settings-harness";
import { mockOf } from "../helpers/mock-of";
import { click, stubImmediateFrames, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(async (path: string, options?: RequestInit) => {
      throw new Error(
        `Unconfigured api() route: ${(options?.method ?? "GET").toUpperCase()} ${path}`,
      );
    }),
    write: vi.fn(async (path: string, _body?: unknown, method = "POST") => {
      throw new Error(`Unconfigured write() route: ${method.toUpperCase()} ${path}`);
    }),
  }),
);

const h = createBotSettingsHarness();

describe("sections", () => {
  it("offers five sections and opens on Profile", async () => {
    await h.open({ initialTab: undefined });
    const nav = h.container.querySelector('[aria-label="Settings sections"]')!;
    expect(Array.from(nav.querySelectorAll("button")).map((item) => item.textContent)).toEqual([
      "Profile",
      "Behavior",
      "Access",
      "Automation",
      "Memory & learning",
    ]);
    expect(nav.querySelector('[aria-current="page"]')?.textContent).toBe("Profile");
    expect(h.container.querySelector<HTMLInputElement>('form input[maxlength="100"]')!.value).toBe(
      "Shared",
    );
    expect(h.container.textContent).toContain("Delete assistant");
  });

  it("disables Save changes until something changes", async () => {
    await h.open();
    expect(h.saveButton().disabled).toBe(true);
    await click("Save changes");
    expect(write).not.toHaveBeenCalled();
    await h.editInstructions();
    expect(h.saveButton().disabled).toBe(false);
  });
});

describe("skills in Behavior", () => {
  const row = (name: string) =>
    Array.from(
      h.container.querySelectorAll<HTMLElement>(
        '.catalog-editor[aria-label="Skills"] .capability-item',
      ),
    ).find((item) => item.textContent?.includes(name))!;

  it("cannot change choices until the authoritative catalog arrives, then saves them with Save changes", async () => {
    let finish!: (value: unknown) => void;
    h.serve(
      "/bots/shared/skills",
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    h.serveWrite("PUT /bots/shared/skills");
    await h.open();
    expect(h.container.textContent).toContain("Loading skills");
    expect(h.container.textContent).not.toContain("No skills were reported");
    await act(async () =>
      finish([{ id: "enabled", name: "Available", description: "", enabled: true }]),
    );
    expect(h.saveButton().disabled).toBe(true);
    await act(async () => row("Available").querySelector("input")!.click());
    await click("Save changes");
    expect(write).toHaveBeenCalledExactlyOnceWith("/bots/shared/skills", { ids: [] }, "PUT");
  });

  it("explains a failed read and allows an explicit retry", async () => {
    h.serve("/bots/shared/skills", () => Promise.reject(new Error("Gateway unavailable")));
    await h.open();
    expect(h.container.textContent).toContain("Gateway unavailable");
    h.serve("/bots/shared/skills", []);
    await click("Retry loading skills");
    expect(h.container.textContent).toContain("No skills were reported by the assistant");
    expect(h.container.textContent).not.toContain("Gateway unavailable");
  });

  it("WEB-10: preserves a skill toggle made while a revisit refresh is still in flight", async () => {
    let finishSecond!: (value: unknown) => void;
    h.serve("/bots/shared/skills", [
      { id: "opt", name: "Optional skill", description: "", enabled: false },
    ]);
    await h.open();
    expect(row("Optional skill").querySelector("input")!.checked).toBe(false);

    // Leave Behavior to Profile and return while the second skills read is held.
    await click("Profile");
    h.serve(
      "/bots/shared/skills",
      new Promise((resolve) => {
        finishSecond = resolve;
      }),
    );
    await click("Behavior");
    await act(async () => row("Optional skill").querySelector("input")!.click());
    expect(row("Optional skill").querySelector("input")!.checked).toBe(true);
    expect(h.saveButton().disabled).toBe(false);

    // Resolving the held refresh must not overwrite the staged toggle.
    await act(async () =>
      finishSecond([{ id: "opt", name: "Optional skill", description: "", enabled: false }]),
    );
    expect(row("Optional skill").querySelector("input")!.checked).toBe(true);
    expect(h.saveButton().disabled).toBe(false);
  });

  it("WEB-10: reports a failed revisit refresh when nothing is staged", async () => {
    h.serve("/bots/shared/skills", [
      { id: "opt", name: "Optional skill", description: "", enabled: false },
    ]);
    await h.open();
    await click("Profile");
    h.serve("/bots/shared/skills", () => Promise.reject(new Error("Refresh broke")));
    await click("Behavior");
    expect(h.container.textContent).toContain("Refresh broke");
    expect(h.container.textContent).toContain("Retry loading skills");
  });
});

it("keeps required skills enabled when the server reports them disabled", async () => {
  h.serve("/bots/shared/skills", [
    {
      id: "required",
      name: "required",
      description: "Required by the harness",
      required: true,
      enabled: false,
    },
    { id: "optional", name: "optional", description: "Profile skill", enabled: false },
  ]);
  h.serveWrite("PUT /bots/shared/skills");
  await h.open();
  const required = h.checkbox("required");
  expect(required.checked).toBe(true);
  expect(required.disabled).toBe(true);
  expect(h.container.textContent?.match(/Required by WildBots/g)).toHaveLength(1);
  await act(async () => h.checkbox("optional").click());
  await click("Save changes");
  expect(write).toHaveBeenCalledExactlyOnceWith(
    "/bots/shared/skills",
    { ids: ["required", "optional"] },
    "PUT",
  );
});

describe("one Save changes", () => {
  it("saves each changed part in order and, after a failure, sends only what is still unsaved", async () => {
    await h.open({ initialTab: "profile" });
    h.serve("/bots/shared/skills", [
      { id: "web", name: "Web search", description: "", enabled: true },
    ]);
    h.serveWrite("PUT /bots/shared/avatar");
    await act(async () =>
      h.container.querySelector<HTMLInputElement>('input[name$="-shape"]:not(:checked)')!.click(),
    );
    await h.editInstructions("New instructions");
    await act(async () => h.checkbox("Web search").click());
    vi.mocked(write)
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error("Runtime is restarting."));
    await click("Save changes");
    expect(vi.mocked(write).mock.calls.map(([path, , method]) => [path, method])).toEqual([
      ["/bots/shared", "PATCH"],
      ["/bots/shared/avatar", "PUT"],
    ]);
    expect(vi.mocked(write).mock.calls[0]?.[1]).toMatchObject({ enabledSkills: [] });
    expect(h.container.textContent).toContain("Runtime is restarting.");
    vi.mocked(write).mockClear();
    await click("Save changes");
    expect(vi.mocked(write).mock.calls.map(([path, , method]) => [path, method])).toEqual([
      ["/bots/shared/avatar", "PUT"],
    ]);
    expect(h.saveButton().disabled).toBe(true);
  });

  it("shows saving and saved on the button itself, then resets", async () => {
    await h.open();
    await h.editInstructions();
    vi.useFakeTimers();
    let finish!: () => void;
    vi.mocked(write).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({});
        }),
    );
    await act(async () => h.saveButton().click());
    expect(h.saveButton().textContent).toBe("Saving…");
    expect(h.saveButton().disabled).toBe(true);
    await act(async () => finish());
    expect(h.saveButton().textContent).toBe("Saved");
    await act(async () => vi.advanceTimersByTimeAsync(2600));
    expect(h.saveButton().textContent).toBe("Save changes");
  });

  it("appears on other sections only while changes are unsaved", async () => {
    await h.open();
    await click("Automation");
    expect(h.saveButton()).toBeNull();
    await h.editInstructions();
    await click("Automation");
    expect(h.saveButton().disabled).toBe(false);
  });
});

it("refuses to save an empty name from any section and takes you to it", async () => {
  await h.open({ initialTab: "profile" });
  await typeInto(h.container.querySelector<HTMLInputElement>("#assistant-name")!, "  ");
  await h.editInstructions();
  await click("Save changes");
  expect(write).not.toHaveBeenCalled();
  expect(
    h.container.querySelector('[aria-label="Settings sections"] [aria-current="page"]')
      ?.textContent,
  ).toBe("Profile");
  expect(h.container.querySelector('[role="alert"]')?.textContent).toBe(
    "Give your assistant a name.",
  );
  expect(document.activeElement).toBe(h.container.querySelector("#assistant-name"));
});

describe("harness", () => {
  const field = () => h.container.querySelector<HTMLSelectElement>("#assistant-harness");
  const options = () =>
    Array.from(field()!.options).map((option) => [option.value, option.disabled]);
  const pick = (value: string) =>
    act(async () => {
      const select = field()!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
  const native: Bootstrap = {
    ...bootstrap,
    harnesses: [
      { id: "codex", available: true },
      { id: "claude-code", available: true },
      { id: "grok", available: false, reason: "Sign in to Grok on the server first." },
    ],
  };

  it("stays out of Simple view while no native harness is available, and Advanced shows all native harnesses", async () => {
    await h.open();
    await click("Behavior");
    expect(field()).toBeNull();
    await h.render({
      bootstrap: { ...bootstrap, preferences: { ...defaultPreferences, presentation: "advanced" } },
    });
    expect(options()).toEqual([
      ["antigravity", true],
      ["codex", true],
      ["claude-code", true],
      ["grok", true],
      ["pi", true],
    ]);
    expect(field()!.value).toBe("antigravity");
  });

  it("keeps a bot on its current harness and sends a harness only once it changes", async () => {
    h.serveWrite("PATCH /bots/shared");
    await h.render({ bootstrap: native });
    await click("Behavior");
    // The harness it runs on is not set up, so Advanced is already open to show why.
    expect(field()!.closest("details")!.open).toBe(true);
    expect(options()).toEqual([
      ["antigravity", true],
      ["codex", false],
      ["claude-code", false],
      ["grok", true],
      ["pi", true],
    ]);
    expect(field()!.value).toBe("antigravity");
    await h.editInstructions("New instructions");
    await click("Save changes");
    expect(vi.mocked(write).mock.calls[0]![1]).not.toHaveProperty("harness");
    vi.mocked(write).mockClear();
    await pick("claude-code");
    expect(h.container.textContent).toContain("Switching starts a fresh session");
    // The button still reads Saved from the first save.
    await act(async () => h.saveButton().click());
    expect(vi.mocked(write).mock.calls[0]![1]).toMatchObject({ harness: "claude-code" });
  });

  it("starts a new assistant on the first available native harness", async () => {
    await h.render({ bot: "new", bootstrap: native });
    await typeInto(h.container.querySelector<HTMLInputElement>("#create-name")!, "Ranch hand");
    await click("Next");
    expect(options().map(([id]) => id)).toEqual([
      "antigravity",
      "codex",
      "claude-code",
      "grok",
      "pi",
    ]);
    expect(field()!.value).toBe("codex");
    const advanced = field()!.closest("details")!;
    expect(advanced.querySelector("summary")!.textContent).toBe("Advanced");
    expect(advanced.open).toBe(false);
    h.serveWrite("POST /bots", { ...bot, id: "ranch-hand", harness: "codex" });
    h.serveWrite("PUT /bots/ranch-hand/avatar");
    await click("Create");
    expect(vi.mocked(write).mock.calls[0]).toMatchObject(["/bots", { harness: "codex" }]);
  });
});

describe("skill reading in Behavior", () => {
  const learningOverview = () => ({
    settings: {
      autoApply: false,
      memoryCharBudget: 4000,
      skillCountBudget: 20,
      lastPrunedAt: null,
    },
    entries: [],
    pending: [],
    skills: [
      {
        id: "sk-1",
        slug: "ranch-plan",
        title: "Ranch Plan",
        description: "Seasonal planning",
        bodyMarkdown: "# Plan",
        status: "active",
        version: 1,
        createdAt: "2026-11-10T12:00:00Z",
        updatedAt: "2026-11-10T12:00:00Z",
      },
    ],
  });

  it("puts a Read skill control on matching learned skills and shows the markdown body", async () => {
    h.serve("/bots/shared/skills", [
      { id: "ranch-plan", name: "ranch-plan", description: "Seasonal planning", enabled: true },
      { id: "plain", name: "plain", description: "", enabled: true },
    ]);
    h.serve("/bots/shared/learning", learningOverview());
    await h.open();
    const rowFor = (name: string) =>
      Array.from(h.container.querySelectorAll(".capability-row")).find(
        (row) => row.querySelector("strong")?.textContent === name,
      )!;
    expect(rowFor("plain").querySelector(".capability-extras")).toBeNull();
    await click("Read skill", rowFor("ranch-plan"));
    expect(rowFor("ranch-plan").textContent).toContain("# Plan");
    expect(h.saveButton().disabled).toBe(true);
  });
});

async function openMemoryForEditing() {
  await h.open();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  stubImmediateFrames();
  const memory = {
    botId: "shared",
    profile: "shared",
    scope: "profile" as const,
    owner: "WildBots",
    notice: "Shared profile.",
    documents: [
      {
        target: "memory" as const,
        label: "Assistant notes",
        revision: "a".repeat(64),
        enabled: true,
        charLimit: 2200,
        charCount: 5,
        entries: [{ id: "1", text: "First" }],
      },
    ],
  };
  h.serve("/bots/shared/memory", memory);
  await click("Memory & learning");
  await typeInto(
    h.container.querySelector<HTMLTextAreaElement>(".memory-panel textarea")!,
    "Edited fact",
  );
  return memory;
}

it("keeps Memory drafts on Close and section changes, and leaves only after explicit discard", async () => {
  await openMemoryForEditing();
  await act(async () =>
    h.container
      .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
      .click(),
  );
  expect(h.onClose).not.toHaveBeenCalled();
  expect(h.container.textContent).toContain("Discard your unsaved changes?");
  await click("Keep editing");
  expect(h.container.querySelector<HTMLTextAreaElement>(".memory-panel textarea")!.value).toBe(
    "Edited fact",
  );
  await click("Profile");
  expect(h.container.textContent).toContain("Leave memory without saving?");
  await click("Keep editing");
  expect(h.container.querySelector<HTMLTextAreaElement>(".memory-panel textarea")!.value).toBe(
    "Edited fact",
  );
  await click("Profile");
  await click("Discard edits and leave");
  expect(h.container.querySelector(".memory-panel")).toBeNull();
  expect(h.onClose).not.toHaveBeenCalled();
});

it("holds Memory navigation and Close while an accepted save is in flight", async () => {
  const memory = await openMemoryForEditing();
  let finish!: (value: typeof memory) => void;
  vi.mocked(write).mockReturnValueOnce(
    new Promise<typeof memory>((resolve) => {
      finish = resolve;
    }),
  );
  await click("Save memories");
  const close = h.container.querySelector<HTMLButtonElement>(
    '[aria-label="Close assistant settings"]',
  )!;
  expect(close.disabled).toBe(true);
  await click("Profile");
  expect(h.container.querySelector(".memory-panel")).not.toBeNull();
  expect(h.container.textContent).not.toContain("Leave memory without saving?");
  const cancel = new Event("cancel", { cancelable: true, bubbles: true });
  await act(async () => {
    h.container.querySelector(".settings-dialog")!.dispatchEvent(cancel);
  });
  expect(cancel.defaultPrevented).toBe(true);
  expect(h.onClose).not.toHaveBeenCalled();
  expect(h.container.textContent).not.toContain("Discard your unsaved changes?");
  await act(async () =>
    finish({
      ...memory,
      documents: [
        {
          ...memory.documents[0]!,
          revision: "b".repeat(64),
          entries: [{ id: "2", text: "Edited fact" }],
        },
      ],
    }),
  );
  expect(close.disabled).toBe(false);
  await act(async () => close.click());
  expect(h.onClose).toHaveBeenCalledTimes(1);
});

describe("routines in Automation", () => {
  const morning = {
    id: "r1",
    botId: bot.id,
    name: "Morning",
    prompt: "Check the gate",
    schedule: "0 7 * * *",
    enabled: true,
  };
  const preview = {
    botId: bot.id,
    schedule: "0 7 * * *",
    kind: "cron",
    timezone: "UTC",
    nextRuns: ["2026-10-01T07:00:00Z"],
  };
  beforeEach(() => {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: vi.fn(),
    });
  });

  it("offers only the owner as a recipient of a private assistant's routines", async () => {
    const household = [
      { id: "one", name: "One", email: "one@example.test" },
      { id: "two", name: "Two", email: "two@example.test" },
    ];
    const recipients = async (assistant: Bot) => {
      await h.remountRoot();
      await h.render({ bot: assistant, bootstrap: { ...bootstrap, household, bots: [assistant] } });
      await click("Automation");
      return Array.from(h.container.querySelectorAll(".routine-manager fieldset label")).map(
        (label) => label.textContent,
      );
    };
    expect(await recipients({ ...bot, id: "mine", shared: false, ownerId: "one" })).toEqual([
      "One",
    ]);
    expect(await recipients(bot)).toEqual(["One", "Two"]);
  });

  it("hides per-routine overrides in Simple presentation and offers them in Advanced", async () => {
    await h.open();
    await click("Automation");
    expect(h.container.querySelector(".routine-manager summary")).toBeNull();
    await h.render({
      bootstrap: {
        ...bootstrap,
        preferences: { ...bootstrap.preferences, presentation: "advanced" },
      },
    });
    expect(h.container.querySelector(".routine-manager summary")?.textContent).toBe("Advanced");
  });

  it("keeps one schedule preview and focuses the editor when editing or choosing a recipe", async () => {
    await h.open();
    const scroll = mockOf(HTMLElement.prototype, "scrollIntoView");
    h.serve("/routines", [morning]);
    await click("Automation");
    const editor = () => h.container.querySelector<HTMLFormElement>(".routine-manager > form")!;
    const name = () => editor().querySelector<HTMLInputElement>("input")!;
    expect(editor().querySelectorAll(".routine-preview-control")).toHaveLength(1);
    await click("Edit", h.container.querySelector(".routine-card")!);
    expect(name().value).toBe("Morning");
    expect(document.activeElement).toBe(name());
    expect(editor().querySelectorAll(".routine-preview-control")).toHaveLength(1);
    await click("Cancel edit");
    expect(document.activeElement?.textContent).toBe("Edit");
    expect(h.container.querySelector(".routine-card")!.contains(document.activeElement)).toBe(true);
    await click("Edit", h.container.querySelector(".routine-card")!);
    await act(async () => h.container.querySelector<HTMLButtonElement>(".routine-preset")!.click());
    expect(name().value).toBe("Ranch upkeep check");
    expect(document.activeElement).toBe(name());
    expect(editor().querySelectorAll(".routine-preview-control")).toHaveLength(1);
    expect(scroll).toHaveBeenCalledWith({ block: "start" });
    expect(write).not.toHaveBeenCalled();
  });

  it("moves focus to a routine saved for the first time once the list shows it", async () => {
    await h.open();
    vi.useFakeTimers();
    vi.mocked(write).mockResolvedValueOnce({ ...preview, schedule: "0 8 * * 6" });
    h.serve("/routines", []);
    await click("Automation");
    await act(async () => h.container.querySelector<HTMLButtonElement>(".routine-preset")!.click());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    h.serve("/routines", [morning]);
    vi.mocked(write).mockResolvedValueOnce(morning);
    await click("Save paused routine");
    const card = h.container.querySelector(".routine-card")!;
    expect(document.activeElement?.textContent).toBe("Edit");
    expect(card.contains(document.activeElement)).toBe(true);
  });

  it("previews the paused weekly recipe automatically and keeps local time across fall-back", async () => {
    await h.open();
    await click("Automation");
    vi.useFakeTimers();
    vi.mocked(write).mockResolvedValueOnce({
      ...preview,
      schedule: "0 16 * * 0",
      timezone: "America/Chicago",
      nextRuns: ["2026-10-25T21:00:00Z", "2026-11-01T22:00:00Z"],
    });
    h.serveWrite("POST /routines");
    const meal = [...h.container.querySelectorAll<HTMLButtonElement>(".routine-preset")].find(
      (option) => option.textContent?.includes("Weekly meal plan"),
    )!;
    await act(async () => meal.click());
    const editor = h.container.querySelector<HTMLFormElement>(".routine-manager > form")!;
    const save = editor.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(save.disabled).toBe(true);
    expect(save.textContent).toBe("Save paused routine");
    expect(editor.textContent).toContain("Every Sunday at 4:00 PM");
    expect(editor.querySelector(".routine-schedule")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(write).toHaveBeenCalledWith("/routines/preview", {
      botId: bot.id,
      schedule: "0 16 * * 0",
    });
    expect(editor.textContent).toContain("America/Chicago");
    expect(editor.textContent).toContain("Paused · No runs scheduled");
    expect(editor.querySelector("time")).toBeNull();
    expect(save.disabled).toBe(false);
    await act(async () => h.checkbox("Run on schedule").click());
    expect(save.textContent).toBe("Enable weekly routine");
    const times = [...editor.querySelectorAll("time")];
    expect(times.map((t) => t.dateTime)).toEqual(["2026-10-25T21:00:00Z", "2026-11-01T22:00:00Z"]);
    expect(times.map((t) => t.textContent)).toEqual([
      expect.stringMatching(/4:00.*PM/),
      expect.stringMatching(/4:00.*PM/),
    ]);
    expect(times[0]!.textContent).not.toEqual(times[1]!.textContent);
    await typeInto(editor.querySelector<HTMLInputElement>('input[type="time"]')!, "08:15");
    expect(save.disabled).toBe(true);
    expect(editor.querySelector("time")).toBeNull();
    const day = editor.querySelectorAll("select")[1];
    await act(async () => {
      day!.value = "2";
      day!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await typeInto(
      editor.querySelector<HTMLInputElement>('input[placeholder="Server default"]')!,
      "Pacific/Honolulu",
    );
    vi.mocked(write).mockResolvedValueOnce({
      ...preview,
      schedule: "15 8 * * 2",
      timezone: "Pacific/Honolulu",
      nextRuns: ["2026-10-27T18:15:00Z"],
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(write).toHaveBeenLastCalledWith("/routines/preview", {
      botId: bot.id,
      schedule: "15 8 * * 2",
      timezone: "Pacific/Honolulu",
    });
    expect(editor.textContent).toContain("Every Tuesday at 8:15 AM");
    await click("Enable weekly routine", editor);
    expect(write).toHaveBeenLastCalledWith(
      "/routines",
      expect.objectContaining({
        schedule: "15 8 * * 2",
        timezone: "Pacific/Honolulu",
        enabled: true,
      }),
    );
  });

  it("keeps arbitrary schedules editable as Custom and refuses a failed preview", async () => {
    await h.open();
    const schedule = "15 6 * * MON,WED";
    h.serve("/routines", [{ ...morning, schedule, enabled: false }]);
    h.serveWrite("PUT /routines/r1");
    await click("Automation");
    await click("Edit", h.container.querySelector(".routine-card")!);
    const editor = h.container.querySelector(".routine-manager > form")!;
    expect(editor.querySelector("select")!.selectedOptions[0]!.textContent).toBe("Custom");
    expect(editor.querySelector<HTMLInputElement>(".routine-schedule")!.value).toBe(schedule);
    vi.mocked(write).mockRejectedValueOnce(new Error("Schedule unavailable"));
    await click("Preview schedule", editor);
    expect(editor.textContent).toContain("Schedule unavailable");
    expect(editor.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);
    vi.mocked(write).mockResolvedValueOnce({ ...preview, schedule });
    await click("Preview schedule", editor);
    await click("Save paused routine", editor);
    expect(write).toHaveBeenLastCalledWith(
      "/routines/r1",
      expect.objectContaining({ schedule, enabled: false }),
      "PUT",
    );
  });

  it("shows whether a routine may sign in and make changes, and saves the choice", async () => {
    await h.open();
    h.serve("/routines", [{ ...morning, allowUnattendedActions: false }]);
    await click("Automation");
    await click("Edit", h.container.querySelector(".routine-card")!);
    const editor = h.container.querySelector(".routine-manager > form")!;
    const label = [...editor.querySelectorAll("label")].find(
      (item) => item.textContent?.trim() === "Let this routine sign in and make changes",
    )!;
    const box = label.querySelector("input")!;
    expect(box.checked).toBe(false);
    const help = editor.querySelector(`[id="${box.getAttribute("aria-describedby")}"]`)!;
    expect(help.textContent).toContain("only a household administrator can turn this on");
    await act(async () => box.click());
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor);
    vi.mocked(write).mockResolvedValueOnce({});
    await click("Save routine", editor);
    expect(write).toHaveBeenLastCalledWith(
      "/routines/r1",
      expect.objectContaining({ allowUnattendedActions: true }),
      "PUT",
    );
  });

  it("reveals recognized schedules under Custom without altering their saved text", async () => {
    await h.open();
    const schedule = "5 0 * * SUN";
    h.serve("/routines", [{ ...morning, schedule, timezone: "America/Chicago" }]);
    await click("Automation");
    const card = h.container.querySelector(".routine-card")!;
    expect(card.textContent).toContain("Every Sunday at 12:05 AM (America/Chicago)");
    await click("Edit", card);
    const editor = h.container.querySelector(".routine-manager > form")!;
    const mode = editor.querySelector("select")!;
    expect(mode.value).toBe("Weekly");
    await act(async () => {
      mode.value = "Custom";
      mode.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(editor.querySelector<HTMLInputElement>(".routine-schedule")!.value).toBe(schedule);
  });

  it("keeps the draft on a stale save and refreshes the version available to reopen", async () => {
    await h.open();
    h.serve("/routines", [{ ...morning, revision: 4 }]);
    await click("Automation");
    const card = () => h.container.querySelector(".routine-card")!;
    await click("Edit", card());
    const editor = h.container.querySelector(".routine-manager > form")!;
    const instructions = () => editor.querySelector<HTMLTextAreaElement>("textarea")!;
    await typeInto(instructions(), "My unsaved edit");
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor);
    h.serve("/routines", [{ ...morning, revision: 5, prompt: "Newer version" }]);
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("Reopen the routine.", 409, "routine_conflict"),
    );
    await click("Save routine", editor);
    expect(write).toHaveBeenLastCalledWith(
      "/routines/r1",
      expect.objectContaining({ revision: 4 }),
      "PUT",
    );
    expect(instructions().value).toBe("My unsaved edit");
    expect(h.container.textContent).toContain("Reopen the routine.");
    await click("Edit", card());
    await click("Discard edits");
    expect(instructions().value).toBe("Newer version");
  });

  it("returns focus to the edited routine after saving the previewed schedule", async () => {
    await h.open();
    h.serve("/routines", [morning]);
    await click("Automation");
    const card = h.container.querySelector(".routine-card")!;
    await click("Edit", card);
    const editor = h.container.querySelector(".routine-manager > form")!;
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor);
    vi.mocked(write).mockResolvedValueOnce({});
    vi.mocked(api).mockClear();
    await click("Save routine", editor);
    expect(write).toHaveBeenLastCalledWith(
      "/routines/r1",
      expect.objectContaining({ name: "Morning", schedule: "0 7 * * *" }),
      "PUT",
    );
    expect(document.activeElement?.textContent).toBe("Edit");
    expect(card.contains(document.activeElement)).toBe(true);
    expect(editor.querySelector("h3")?.textContent).toBe("New routine");
  });

  it("offers Show runs in chat per routine as this person's preference, not a routine change", async () => {
    h.serve("/routines", [
      {
        id: "r1",
        botId: bot.id,
        name: "Certificates",
        prompt: "",
        schedule: "every 6h",
        enabled: true,
      },
    ]);
    const edits: ((value: typeof bootstrap.preferences) => typeof bootstrap.preferences)[] = [];
    // Like the session: the edit's result goes on screen at once while its save stays on its way.
    let shown = bootstrap;
    const editPreferences = vi.fn(
      (edit: (value: typeof bootstrap.preferences) => typeof bootstrap.preferences) => {
        edits.push(edit);
        shown = { ...shown, preferences: edit(shown.preferences) };
        h.root.render(
          createElement(BotSettings, {
            bot,
            bootstrap: shown,
            onClose: h.onClose,
            onSaved: h.onSaved,
            editPreferences,
          }),
        );
        return new Promise<never>(() => {});
      },
    );
    await h.render({ editPreferences });
    await click("Automation");
    const toggle = () => h.container.querySelector<HTMLInputElement>(".routine-chat-toggle input")!;
    expect(toggle().checked).toBe(true);
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(false);
    expect(edits.at(-1)!(bootstrap.preferences).hiddenRoutineRuns).toEqual([
      { botId: bot.id, routineId: "r1" },
    ]);
    await act(async () => toggle().click());
    expect(toggle().checked).toBe(true);
    expect(
      edits.at(-1)!({
        ...bootstrap.preferences,
        hiddenRoutineRuns: [{ botId: bot.id, routineId: "r1" }],
      }).hiddenRoutineRuns,
    ).toEqual([]);
    expect(write).not.toHaveBeenCalled();
  });

  // The app's toast sits outside this modal, where a person in it cannot reach it.
  it("says inside the sheet, in view, when a Show runs in chat change was refused", async () => {
    const scrolled = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: function (this: HTMLElement) {
        scrolled(this);
      },
    });
    onTestFinished(() => {
      delete (HTMLElement.prototype as Partial<HTMLElement>).scrollIntoView;
    });
    h.serve("/routines", [
      {
        id: "r1",
        botId: bot.id,
        name: "Certificates",
        prompt: "",
        schedule: "every 6h",
        enabled: true,
      },
    ]);
    const editPreferences = vi.fn(() => new Promise<never>(() => {}));
    await h.render({ editPreferences });
    await click("Automation");
    await act(async () =>
      h.container.querySelector<HTMLInputElement>(".routine-chat-toggle input")!.click(),
    );
    await h.render({
      editPreferences,
      saveRefusal: { message: "Your change didn't save. The server refused that change.", id: 1 },
    });
    const alert = h.container.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe("Your change didn't save. The server refused that change.");
    expect(scrolled).toHaveBeenCalledWith(alert);
  });

  it("posts a routine's results in chosen group chats, and never sends rooms it could not read", async () => {
    await h.open();
    const member = { member_id: "shared", profile: "shared", handle: "shared" };
    h.serve("/groups", {
      supported: true,
      canSend: true,
      routineDelivery: true,
      rooms: [
        { room_id: "team", name: "Weekend plans", members: [member] },
        { room_id: "barn", name: "Barn crew", members: [member] },
      ],
    });
    const routine = {
      botId: bot.id,
      prompt: "Check the gate",
      schedule: "0 7 * * *",
      enabled: true,
    };
    h.serve("/routines", [
      { ...routine, id: "r1", name: "Morning", roomIds: ["team"] },
      { ...routine, id: "r2", name: "Evening" },
    ]);
    h.serveWrite("PATCH /routines/r1/state", { ok: true });
    await click("Automation");
    const [first, second] = h.container.querySelectorAll(".routine-card");
    expect(first!.textContent).toContain("Posts inWeekend plans");
    // Pausing patches only enabled state and never sends a stale whole routine or room list.
    await click("Pause", first);
    expect(write).toHaveBeenLastCalledWith("/routines/r1/state", { enabled: false }, "PATCH");
    const editor = h.container.querySelector(".routine-manager > form")!;
    const rooms = () =>
      Array.from(editor.querySelectorAll("fieldset")).find(
        (set) =>
          set.querySelector("legend")?.textContent === "Also post results in these group chats",
      );
    await click("Edit", first);
    expect(
      Array.from(rooms()!.querySelectorAll("label")).map((label) => [
        label.textContent,
        label.querySelector("input")!.checked,
      ]),
    ).toEqual([
      ["Weekend plans", true],
      ["Barn crew", false],
    ]);
    await act(async () => rooms()!.querySelectorAll("input")[1]!.click());
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor);
    vi.mocked(write).mockResolvedValueOnce({});
    await click("Save routine", editor);
    expect(write).toHaveBeenLastCalledWith(
      "/routines/r1",
      expect.objectContaining({ roomIds: ["team", "barn"] }),
      "PUT",
    );
    // The server could not say where Evening posts, so its editor offers no rooms and sends none.
    await click("Edit", second);
    expect(rooms()).toBeUndefined();
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor);
    vi.mocked(write).mockResolvedValueOnce({});
    await click("Save routine", editor);
    expect(vi.mocked(write).mock.calls.at(-1)![0]).toBe("/routines/r2");
    expect(
      (vi.mocked(write).mock.calls.at(-1)![1] as { roomIds?: string[] }).roomIds,
    ).toBeUndefined();
  });

  it("omits stale roomIds when editing a routine with rooms while group routine delivery is unavailable", async () => {
    await h.open();
    h.serve("/groups", { supported: false, canSend: false, routineDelivery: false, rooms: [] });
    h.serve("/routines", [
      {
        id: "r1",
        botId: bot.id,
        name: "Morning",
        prompt: "Check the gate",
        schedule: "0 7 * * *",
        enabled: false,
        roomIds: ["team"],
      },
    ]);
    await click("Automation");
    const editor = h.container.querySelector(".routine-manager > form")!;
    const card = h.container.querySelector(".routine-card")!;
    await click("Edit", card);
    expect(
      Array.from(editor.querySelectorAll("fieldset")).find(
        (set) =>
          set.querySelector("legend")?.textContent === "Also post results in these group chats",
      ),
    ).toBeUndefined();
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor);
    vi.mocked(write).mockResolvedValueOnce({});
    await click("Save paused routine", editor);
    const lastCall = vi.mocked(write).mock.calls.at(-1)!;
    expect(lastCall[0]).toBe("/routines/r1");
    expect(lastCall[2]).toBe("PUT");
    expect(Object.hasOwn(lastCall[1] as object, "roomIds")).toBe(false);
  });

  it("asks before discarding unsaved routine edits on section change and close, while clean forms and recipes never ask", async () => {
    await h.open();
    h.serve("/routines", [morning]);
    h.serve("/bots/shared/memory", {
      botId: "shared",
      profile: "shared",
      scope: "profile",
      owner: "WildBots",
      notice: "",
      documents: [],
    });
    await click("Automation");
    const editor = () => h.container.querySelector<HTMLFormElement>(".routine-manager > form")!;
    const instructions = () => editor().querySelector<HTMLTextAreaElement>("textarea")!;

    // Opening a recipe and previewing a schedule do not count as unsaved edits.
    await act(async () => h.container.querySelector<HTMLButtonElement>(".routine-preset")!.click());
    vi.mocked(write).mockResolvedValueOnce({ ...preview, schedule: "0 8 * * 6" });
    await click("Preview schedule", editor());
    await click("Profile");
    expect(h.container.textContent).not.toContain("Leave routines without saving?");
    expect(h.container.querySelector(".routine-manager")).toBeNull();

    // Typing instructions marks the form dirty for both Close and section changes.
    await click("Automation");
    await typeInto(instructions(), "Check the water troughs");
    await act(async () =>
      h.container
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    expect(h.onClose).not.toHaveBeenCalled();
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    await click("Keep editing");
    expect(instructions().value).toBe("Check the water troughs");

    await click("Memory & learning");
    expect(h.container.textContent).toContain("Leave routines without saving?");
    await click("Keep editing");
    expect(instructions().value).toBe("Check the water troughs");

    await click("Memory & learning");
    await click("Discard edits and leave");
    expect(h.container.querySelector(".routine-manager")).toBeNull();
    expect(h.onClose).not.toHaveBeenCalled();

    // Returning to Automation starts clean, so closing no longer asks.
    await click("Automation");
    await act(async () =>
      h.container
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("asks before a recipe or another Edit replaces unsaved routine edits, and clears dirty on save", async () => {
    await h.open();
    const evening = { ...morning, id: "r2", name: "Evening", prompt: "Lock the barn" };
    h.serve("/routines", [morning, evening]);
    await click("Automation");
    const cards = () => h.container.querySelectorAll(".routine-card");
    const editor = () => h.container.querySelector<HTMLFormElement>(".routine-manager > form")!;
    const instructions = () => editor().querySelector<HTMLTextAreaElement>("textarea")!;

    await click("Edit", cards()[0]);
    await typeInto(instructions(), "Check the south fence");

    // Recipe asks first and keeps text until confirmed.
    await act(async () => h.container.querySelector<HTMLButtonElement>(".routine-preset")!.click());
    expect(h.container.textContent).toContain("Discard routine edits?");
    await click("Keep editing");
    expect(instructions().value).toBe("Check the south fence");

    // Edit on another routine asks first and keeps text until confirmed.
    await click("Edit", cards()[1]);
    expect(h.container.textContent).toContain("Discard routine edits?");
    await click("Keep editing");
    expect(instructions().value).toBe("Check the south fence");

    await click("Edit", cards()[1]);
    await click("Discard edits");
    expect(instructions().value).toBe("Lock the barn");

    // Replacing with a recipe after confirming loads the recipe cleanly.
    await typeInto(instructions(), "Lock the barn and shed");
    await act(async () => h.container.querySelector<HTMLButtonElement>(".routine-preset")!.click());
    await click("Discard edits");
    expect(editor().querySelector<HTMLInputElement>("input")!.value).toBe("Ranch upkeep check");

    // Saving a dirty routine clears the dirty flag before moving focus, so closing never asks.
    await click("Edit", cards()[0]);
    await typeInto(instructions(), "Updated gate check");
    vi.mocked(write).mockResolvedValueOnce(preview);
    await click("Preview schedule", editor());
    vi.mocked(write).mockResolvedValueOnce({});
    await click("Save routine", editor());
    expect(document.activeElement?.textContent).toBe("Edit");
    await act(async () =>
      h.container
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("resets the editor when deleting the routine being edited and keeps edits when deleting another", async () => {
    await h.open();
    const evening = { ...morning, id: "r2", name: "Evening", prompt: "Lock the barn" };
    h.serve("/routines", [morning, evening]);
    h.serveWrite("DELETE /routines/r2", { ok: true });
    h.serveWrite("DELETE /routines/r1", { ok: true });
    await click("Automation");
    const cards = () => h.container.querySelectorAll(".routine-card");
    const editor = () => h.container.querySelector<HTMLFormElement>(".routine-manager > form")!;
    const instructions = () => editor().querySelector<HTMLTextAreaElement>("textarea")!;

    await click("Edit", cards()[0]);
    await typeInto(instructions(), "Unfinished morning edit");

    // Deleting a different routine keeps the editor's unsaved work intact.
    await click("Delete", cards()[1]);
    await click("Confirm delete", cards()[1]);
    expect(editor().querySelector("h3")?.textContent).toBe("Edit routine");
    expect(instructions().value).toBe("Unfinished morning edit");

    // Deleting the routine currently in the editor resets it and clears dirty state.
    await click("Delete", cards()[0]);
    await click("Confirm delete", cards()[0]);
    expect(editor().querySelector("h3")?.textContent).toBe("New routine");
    expect(instructions().value).toBe("");
    await act(async () =>
      h.container
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("WEB-09a: keeps newer routine instructions typed while a save is in flight", async () => {
    let resolveSave!: (value: unknown) => void;
    await h.open();
    h.serve("/routines", [morning]);
    h.serveWrite("POST /routines/preview", { ...preview, schedule: morning.schedule });
    h.serveWrite(
      "PUT /routines/r1",
      () =>
        new Promise((resolve) => {
          resolveSave = resolve;
        }),
    );
    await click("Automation");
    const editor = () => h.container.querySelector<HTMLFormElement>(".routine-manager > form")!;
    const instructions = () => editor().querySelector<HTMLTextAreaElement>("textarea")!;
    await click("Edit", h.container.querySelector(".routine-card")!);
    await typeInto(instructions(), "Saved earlier");
    await click("Preview schedule", editor());
    const submitLabel =
      editor().querySelector<HTMLButtonElement>('button[type="submit"]')!.textContent;
    await click(submitLabel, editor());
    await typeInto(instructions(), "Newer draft typed while saving");
    await act(async () => resolveSave({ ...morning, revision: 6, prompt: "Saved earlier" }));
    expect(instructions().value).toBe("Newer draft typed while saving");
    expect(h.container.textContent).toContain("newer edits are still unsaved");
    h.serveWrite("PUT /routines/r1", { ...morning, revision: 7 });
    await click(submitLabel, editor());
    expect(write).toHaveBeenLastCalledWith(
      "/routines/r1",
      expect.objectContaining({ revision: 6, prompt: "Newer draft typed while saving" }),
      "PUT",
    );
  });
});
