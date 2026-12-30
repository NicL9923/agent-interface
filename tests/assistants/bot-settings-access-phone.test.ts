// @vitest-environment jsdom
import { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BotSettings } from "../../src/BotSettings";
import { api, ApiError, write } from "../../src/client-api";
import type { Bot } from "../../src/shared/types";
import { bot, bootstrap, createBotSettingsHarness } from "../helpers/bot-settings-harness";
import { click, reducedMotionOnly, stubImmediateFrames, typeInto } from "../ui-harness";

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

describe("assistant deletion", () => {
  beforeEach(() => h.open({ initialTab: "profile" }));

  it("opens and cancels confirmation without submitting the settings form", async () => {
    await click("Delete assistant");
    expect(h.container.textContent).toContain("Delete Shared?");
    await click("Keep assistant");
    expect(h.container.textContent).not.toContain("Delete Shared?");
    expect(write).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
    expect(h.onSaved).not.toHaveBeenCalled();
  });

  it("confirmed deletion sends only DELETE and never saves the form", async () => {
    h.serveWrite("DELETE /bots/shared");
    await click("Delete assistant");
    await click("Yes, delete");
    expect(write).toHaveBeenCalledExactlyOnceWith("/bots/shared", {}, "DELETE");
    expect(api).not.toHaveBeenCalled();
    expect(h.onClose).toHaveBeenCalledTimes(1);
    expect(h.onSaved).toHaveBeenCalledTimes(1);
  });
});

describe("making an assistant personal", () => {
  const uncheckShared = () => act(async () => h.checkbox("Shared with your household").click());

  it("asks before hiding a shared assistant from the household, and sends nothing until confirmed", async () => {
    await h.open({ initialTab: "profile" });
    h.serveWrite("PATCH /bots/shared");
    await uncheckShared();
    expect(h.container.textContent).toContain("Only you see a personal assistant in WildBots.");
    await h.submit();
    expect(h.container.textContent).toContain("It will disappear for the rest of the household");
    expect(write).not.toHaveBeenCalled();
    await click("Keep editing");
    expect(write).not.toHaveBeenCalled();
    await h.submit();
    await click("Make it personal");
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/bots/shared",
      expect.objectContaining({ shared: false, confirmPrivate: true }),
      "PATCH",
    );
    expect(h.container.textContent).toContain("Assistant saved.");
    expect(h.container.textContent).not.toContain("Changes saved for both household members.");
  });

  it("asks when the server reports the assistant is still visible to others", async () => {
    // The roster said it was already this person's, but another member shared it meanwhile.
    await h.open({ bot: { ...bot, id: "mine", shared: false, ownerId: "one" } });
    h.serveWrite("PATCH /bots/mine");
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("Confirm making this assistant personal.", 409, "private_confirmation_required"),
    );
    await h.editInstructions("Updated");
    await click("Save changes");
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/bots/mine",
      expect.not.objectContaining({ confirmPrivate: true }),
      "PATCH",
    );
    await click("Make it personal");
    expect(write).toHaveBeenLastCalledWith(
      "/bots/mine",
      expect.objectContaining({ shared: false, confirmPrivate: true }),
      "PATCH",
    );
  });

  it("shows why sharing failed and reloads nothing", async () => {
    await h.open({
      initialTab: "profile",
      bot: { ...bot, id: "mine", shared: false, ownerId: "one" },
      bootstrap: { ...bootstrap, preferences: { ...bootstrap.preferences, mainBotId: "mine" } },
    });
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("Could not finish sharing this assistant.", 502),
    );
    await act(async () => h.checkbox("Shared with your household").click());
    await click("Save changes");
    await click("Share it");
    expect(write).toHaveBeenLastCalledWith(
      "/bots/mine",
      expect.objectContaining({ shared: true, confirmMainCleared: true }),
      "PATCH",
    );
    expect(h.onSaved).not.toHaveBeenCalled();
    expect(h.container.textContent).toContain("Could not finish sharing this assistant.");
  });

  it("asks again after the assistant is re-shared instead of reusing old consent", async () => {
    await h.open({ initialTab: "profile" });
    h.serveWrite("PATCH /bots/shared");
    await uncheckShared();
    await h.submit();
    await click("Make it personal");
    await uncheckShared();
    await h.submit();
    expect(write).toHaveBeenLastCalledWith(
      "/bots/shared",
      expect.objectContaining({ shared: true }),
      "PATCH",
    );
    expect(vi.mocked(write).mock.calls.at(-1)?.[1]).not.toHaveProperty("confirmPrivate");
    vi.mocked(write).mockClear();
    await uncheckShared();
    await h.submit();
    expect(h.container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Make Shared personal?",
    );
    expect(write).not.toHaveBeenCalled();
  });
});

describe("settings confirmations", () => {
  const prompt = () => h.container.querySelector<HTMLDialogElement>('[role="alertdialog"]')!;
  const askPersonal = async () => {
    await h.open({ initialTab: "profile" });
    await act(async () => h.checkbox("Shared with your household").click());
    h.saveButton().focus();
    await click("Save changes");
  };

  it("focuses the safe choice and keeps Escape inside the confirmation", async () => {
    await askPersonal();
    expect(prompt().textContent).toContain("It will disappear for the rest of the household");
    expect(document.activeElement?.textContent).toBe("Keep editing");
    await act(async () =>
      prompt().dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true })),
    );
    expect(prompt()).toBeNull();
    expect(h.container.querySelector(".settings-dialog")?.hasAttribute("open")).toBe(true);
    expect(h.container.textContent).not.toContain("Discard your unsaved changes?");
    expect(document.activeElement).toBe(h.saveButton());
    expect(write).not.toHaveBeenCalled();
  });

  it("keeps a confirmation close event away from the unsaved editor guard", async () => {
    await askPersonal();
    await act(async () => {
      prompt().open = false;
      prompt().dispatchEvent(new Event("close", { bubbles: true }));
    });
    expect(prompt()).toBeNull();
    expect(h.container.querySelector<HTMLDialogElement>(".settings-dialog")!.open).toBe(true);
    expect(h.container.textContent).not.toContain("Discard your unsaved changes?");
    expect(write).not.toHaveBeenCalled();
  });

  it("puts the server's model warning inside the confirmation without a second banner", async () => {
    await h.open();
    await h.editInstructions();
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("This model has a higher price", 409, "MODEL_CONFIRMATION_REQUIRED", true),
    );
    await click("Save changes");
    expect(prompt().textContent).toContain("This model has a higher price");
    expect(h.container.querySelector('[data-slot="form-message"]')).toBeNull();
    expect(document.activeElement?.textContent).toBe("Keep editing");
    await click("Keep editing");
    expect(document.activeElement).toBe(h.saveButton());
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("returns focus to Delete assistant after keeping it", async () => {
    await h.open({ initialTab: "profile" });
    const trigger = Array.from(h.container.querySelectorAll("button")).find(
      (button) => button.textContent === "Delete assistant",
    )!;
    trigger.focus();
    await click("Delete assistant");
    expect(document.activeElement?.textContent).toBe("Keep assistant");
    await click("Keep assistant");
    expect(document.activeElement).toBe(trigger);
    expect(write).not.toHaveBeenCalled();
  });

  it("confirms a model only after the explicit action, then finishes the whole save", async () => {
    h.serve("/bots/shared/skills", [
      { id: "web", name: "Web search", description: "", enabled: true },
    ]);
    h.serveWrite("PATCH /bots/shared");
    await h.open();
    await h.editInstructions();
    await act(async () => h.checkbox("Web search").click());
    vi.mocked(write).mockRejectedValueOnce(
      new ApiError("This model has a higher price", 409, "MODEL_CONFIRMATION_REQUIRED", true),
    );
    await click("Save changes");
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith(
      "/bots/shared",
      expect.objectContaining({ confirmModel: false }),
      "PATCH",
    );
    await click("Confirm this model");
    expect(prompt()).toBeNull();
    expect(
      vi
        .mocked(write)
        .mock.calls.slice(1)
        .map(([path, body]) => [
          path,
          (body as { confirmModel?: boolean }).confirmModel,
          (body as { enabledSkills?: string[] }).enabledSkills,
        ]),
    ).toEqual([["/bots/shared", true, []]]);
  });
});

it("clears expensive-model confirmation when a different model is selected", async () => {
  h.serve("/models", {
    provider: "provider",
    model: "test",
    providers: [
      {
        id: "provider",
        name: "Provider",
        authenticated: true,
        models: [{ id: "other", name: "Other model", available: true }],
      },
    ],
  });
  h.serveWrite("PATCH /bots/shared");
  await h.open();
  await h.editInstructions();
  vi.mocked(write).mockRejectedValueOnce(
    new ApiError("This model has a higher price", 409, "MODEL_CONFIRMATION_REQUIRED", true),
  );
  await h.submit();
  expect(h.container.textContent).toContain("Confirm this model");
  await click("Keep editing");
  await click("Other model");
  expect(h.container.textContent).not.toContain("Confirm this model");
  expect(h.container.textContent).not.toContain("This model has a higher price");
  await h.submit();
  expect(write).toHaveBeenLastCalledWith(
    "/bots/shared",
    expect.objectContaining({
      provider: "provider",
      model: "other",
      shared: true,
      confirmModel: false,
    }),
    "PATCH",
  );
});

describe("phone navigation", () => {
  const compact = async () => {
    const media = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) =>
        reducedMotionOnly(query)
          ? { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }
          : media,
      ),
    );
    stubImmediateFrames();
    // A phone opens on the section list only when no section was asked for.
    await h.open({ initialTab: undefined });
    return media;
  };
  const rows = () =>
    Array.from(h.container.querySelectorAll<HTMLButtonElement>(".settings-index .settings-row"));
  const title = () => h.container.querySelector("#assistant-settings-title")!;

  it("opens on the section list with summaries, pushes into a section, and comes back", async () => {
    await compact();
    expect(h.saveButton()).toBeNull();
    expect(h.container.querySelector(".settings-tabs")).toBeNull();
    expect(
      rows().map((row) => [
        row.querySelector(".row-label")?.textContent,
        row.querySelector("small")?.textContent,
      ]),
    ).toEqual([
      ["Profile", "Shared with your household"],
      ["Behavior", "Antigravity · test"],
      ["Access", "Logins and MCP servers"],
      ["Automation", "Scheduled routines"],
      ["Memory & learning", "What it remembers and learns"],
    ]);
    expect(title().textContent).toBe("Shared");
    await act(async () => rows()[1]!.click());
    expect(title().textContent).toBe("Behavior");
    expect(document.activeElement).toBe(title());
    expect(h.container.querySelector("#assistant-instructions")).not.toBeNull();
    await act(async () =>
      h.container.querySelector<HTMLButtonElement>('[aria-label="All settings"]')!.click(),
    );
    expect(rows()).toHaveLength(5);
    expect(h.container.querySelector('[aria-label="All settings"]')).toBeNull();
  });

  it("keeps unsaved changes and Save across the list", async () => {
    await compact();
    await act(async () => rows()[1]!.click());
    await typeInto(
      h.container.querySelector<HTMLTextAreaElement>("#assistant-instructions")!,
      "Phone edit",
    );
    await act(async () =>
      h.container.querySelector<HTMLButtonElement>('[aria-label="All settings"]')!.click(),
    );
    expect(h.saveButton().disabled).toBe(false);
    await act(async () => rows()[1]!.click());
    expect(h.container.querySelector<HTMLTextAreaElement>("#assistant-instructions")!.value).toBe(
      "Phone edit",
    );
  });

  it("switches layouts on viewport changes and cleans up its media listener", async () => {
    const media = await compact();
    const changed = media.addEventListener.mock.calls[0]![1] as () => void;
    media.matches = false;
    await act(async () => changed());
    expect(
      Array.from(h.container.querySelectorAll(".settings-tabs button")).map(
        (button) => button.textContent,
      ),
    ).toHaveLength(5);
    expect(h.container.querySelector(".settings-index")).toBeNull();
    await act(async () => h.root.unmount());
    expect(media.removeEventListener).toHaveBeenCalledWith("change", changed);
  });
});

describe("MCP servers in Access", () => {
  const advanced = {
    ...bootstrap,
    preferences: { ...bootstrap.preferences, presentation: "advanced" as const },
  };
  const remount = async (props: Partial<Parameters<typeof BotSettings>[0]>) => {
    await h.open(props);
    await click("Access");
  };

  it("offers every configured server as a switch and saves the choice with Save changes", async () => {
    h.serveWrite("PATCH /bots/shared");
    await remount({
      bootstrap: advanced,
      bot: {
        ...bot,
        availableMcpServers: ["notes", "calendar"],
        enabledMcpServers: ["calendar", "retired"],
      },
    });
    const group = h.container.querySelector('[aria-labelledby="settings-mcp-heading"]')!;
    expect(
      Array.from(group.querySelectorAll("label")).map((label) => [
        label.querySelector("strong")?.textContent,
        label.querySelector("input")!.checked,
      ]),
    ).toEqual([
      ["calendar", true],
      ["notes", false],
      ["retired", true],
    ]);
    expect(group.textContent).toContain("Not configured");
    expect(group.textContent).toContain("Saved, but no longer reported by this server");
    await act(async () => h.checkbox("notes").click());
    await click("Save changes");
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/bots/shared",
      expect.objectContaining({ enabledMcpServers: ["calendar", "retired", "notes"] }),
      "PATCH",
    );
  });

  it("lets a person explicitly remove an unconfigured saved MCP server", async () => {
    h.serveWrite("PATCH /bots/shared");
    await remount({
      bootstrap: advanced,
      bot: {
        ...bot,
        availableMcpServers: ["calendar"],
        enabledMcpServers: ["calendar", "retired"],
      },
    });
    const group = h.container.querySelector('[aria-labelledby="settings-mcp-heading"]')!;
    expect(group.textContent).toContain("Not configured");
    await click("Remove", group);
    await click("Save changes");
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/bots/shared",
      expect.objectContaining({ enabledMcpServers: ["calendar"] }),
      "PATCH",
    );
  });

  it("shows only Skills in Behavior", async () => {
    await h.remountRoot();
    await h.render();
    await click("Behavior");
    expect(h.container.querySelector('.catalog-editor[aria-label="Tools"]')).toBeNull();
    expect(h.container.querySelector('.catalog-editor[aria-label="Skills"]')).not.toBeNull();
  });

  it("shows configured servers in Simple presentation and sends saved servers unchanged", async () => {
    h.serveWrite("PATCH /bots/shared");
    await remount({
      bot: { ...bot, availableMcpServers: ["calendar"], enabledMcpServers: ["calendar"] },
    });
    expect(h.container.textContent).toContain("MCP servers");
    await h.editInstructions();
    await click("Save changes");
    expect(write).toHaveBeenCalledWith(
      "/bots/shared",
      expect.objectContaining({ enabledMcpServers: ["calendar"] }),
      "PATCH",
    );
  });
});

it("loads roster detail before showing a writable settings form", async () => {
  let finish!: (value: Bot) => void;
  vi.mocked(api).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const { instructions: _omit, ...noInstructions } = bot;
  await h.render({ bot: noInstructions });
  expect(h.container.querySelector("form")).toBeNull();
  await act(async () =>
    finish({ ...bot, instructions: "Saved instructions", enabledMcpServers: ["calendar"] }),
  );
  await click("Behavior");
  expect(h.container.querySelector<HTMLTextAreaElement>("#assistant-instructions")!.value).toBe(
    "Saved instructions",
  );
});

describe("lean roster settings", () => {
  it("keeps one dialog, retries detail, and PATCHes only loaded configuration without reloading on roster refresh", async () => {
    const { instructions, ...lean } = bot;
    let finish!: (value: Bot) => void;
    h.serveWrite("PATCH /bots/shared");
    vi.mocked(api).mockRejectedValueOnce(new Error("Detail unavailable"));
    await h.render({ bot: lean });
    const dialog = h.container.querySelector("dialog")!;
    const heading = dialog.querySelector("#assistant-settings-title")!;
    const close = dialog.querySelector('[aria-label="Close assistant settings"]')!;
    expect(h.container.textContent).toContain("Detail unavailable");
    expect(h.container.querySelector("form")).toBeNull();
    expect(write).not.toHaveBeenCalled();
    vi.mocked(api).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await click("Retry settings");
    expect(document.activeElement).toBe(heading);
    expect(h.container.querySelector("dialog")).toBe(dialog);
    expect(h.container.querySelector("form")).toBeNull();
    await act(async () =>
      finish({ ...lean, instructions: "Keep this saved SOUL", enabledMcpServers: ["calendar"] }),
    );
    expect(h.container.querySelector("dialog")).toBe(dialog);
    expect(dialog.querySelector("#assistant-settings-title")).toBe(heading);
    expect(dialog.querySelector('[aria-label="Close assistant settings"]')).toBe(close);
    expect(document.activeElement).toBe(heading);
    vi.mocked(api).mockClear();
    await h.render({ bot: { ...lean, activity: "working" } });
    expect(api).not.toHaveBeenCalled();
    await typeInto(
      h.container.querySelector<HTMLTextAreaElement>("#assistant-description")!,
      "Now described",
    );
    await h.submit();
    expect(write).toHaveBeenCalledWith(
      "/bots/shared",
      expect.objectContaining({
        instructions: "Keep this saved SOUL",
        enabledMcpServers: ["calendar"],
        description: "Now described",
      }),
      "PATCH",
    );
    const payload = vi.mocked(write).mock.calls.at(-1)![1];
    expect(payload).not.toHaveProperty("enabledTools");
    expect(payload).not.toHaveProperty("enabledSkills");
  });
});
