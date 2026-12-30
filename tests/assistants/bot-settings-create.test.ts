// @vitest-environment jsdom
import { act, createElement, StrictMode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BotSettings } from "../../src/BotSettings";
import { api, write } from "../../src/client-api";
import { preparePortrait } from "../../src/portrait-upload";
import { BOT_LIMITS } from "../../src/shared/limits";
import type { Bot } from "../../src/shared/types";
import { bot, bootstrap, createBotSettingsHarness } from "../helpers/bot-settings-harness";
import { mockOf } from "../helpers/mock-of";
import { click, typeInto } from "../ui-harness";

// jsdom decodes no image and has no canvas, so the real resize and PNG encode cannot run; the upload and error paths around it do.
vi.mock("../../src/portrait-upload", () => ({
  preparePortrait: vi.fn(async (file: File) => file),
}));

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

describe("closing with unsaved edits", () => {
  const dialog = () => h.container.querySelector("dialog")!;
  const instructions = () =>
    h.container.querySelector<HTMLTextAreaElement>("#assistant-instructions")!;
  const escape = async () => {
    const event = new Event("cancel", { cancelable: true });
    await act(async () => dialog().dispatchEvent(event));
    return event;
  };

  it("closes on Escape without asking when nothing changed", async () => {
    await h.open();
    const event = await escape();
    expect(event.defaultPrevented).toBe(false);
    expect(h.container.textContent).not.toContain("Discard your unsaved changes?");
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("asks on Escape after an edit and keeps the edit when told to keep editing", async () => {
    await h.open();
    await h.editInstructions();
    const event = await escape();
    expect(event.defaultPrevented).toBe(true);
    expect(h.onClose).not.toHaveBeenCalled();
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    expect(document.activeElement?.textContent).toBe("Keep editing");
    await click("Keep editing");
    expect(h.container.textContent).not.toContain("Discard your unsaved changes?");
    expect(instructions().value).toBe("Rewritten from scratch");
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it("discards only after confirmation, from either way of closing", async () => {
    await h.open();
    await h.editInstructions();
    await act(async () =>
      h.container
        .querySelector<HTMLButtonElement>('[aria-label="Close assistant settings"]')!
        .click(),
    );
    expect(h.onClose).not.toHaveBeenCalled();
    await click("Discard changes");
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("stops asking once an edit is reverted", async () => {
    await h.open();
    await h.editInstructions();
    await h.editInstructions("");
    await escape();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("treats saved changes as the new baseline", async () => {
    await h.open();
    h.serveWrite("PATCH /bots/shared");
    await h.editInstructions();
    await click("Save changes");
    expect(write).toHaveBeenCalledWith(
      "/bots/shared",
      expect.objectContaining({ instructions: "Rewritten from scratch" }),
      "PATCH",
    );
    await escape();
    expect(h.container.textContent).not.toContain("Discard your unsaved changes?");
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("uses the saved name in the heading and confirmations after a rename", async () => {
    await h.open({ initialTab: "profile" });
    h.serveWrite("PATCH /bots/shared");
    const heading = () => h.container.querySelector("#assistant-settings-title")!.textContent;
    await typeInto(
      h.container.querySelector<HTMLInputElement>('form input[maxlength="100"]')!,
      "Garden companion",
    );
    expect(heading()).toBe("Shared");
    vi.mocked(write).mockRejectedValueOnce(new Error("Gateway unavailable"));
    await click("Save changes");
    expect(heading()).toBe("Shared");
    await click("Save changes");
    expect(heading()).toBe("Garden companion");
    await click("Delete assistant");
    expect(h.container.querySelector('[role="alertdialog"]')?.textContent).toContain(
      "Delete Garden companion?",
    );
  });

  it("keeps the baseline when a save fails", async () => {
    await h.open();
    await h.editInstructions();
    vi.mocked(write).mockRejectedValueOnce(new Error("Gateway unavailable"));
    await h.submit();
    await escape();
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it("treats an unsaved avatar change as an edit until it is saved", async () => {
    await h.open({ initialTab: "profile" });
    h.serveWrite("PUT /bots/shared/avatar");
    await act(async () =>
      h.container.querySelector<HTMLInputElement>('input[name$="-shape"]:not(:checked)')!.click(),
    );
    await escape();
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    await click("Keep editing");
    await click("Save changes");
    expect(write).toHaveBeenCalledExactlyOnceWith("/bots/shared/avatar", expect.anything(), "PUT");
    await escape();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("reopens the dialog when the browser closes it without a cancelable Escape", async () => {
    await h.open();
    await h.editInstructions();
    mockOf(HTMLDialogElement.prototype, "showModal").mockClear();
    dialog().open = false;
    await act(async () => dialog().dispatchEvent(new Event("close")));
    expect(mockOf(HTMLDialogElement.prototype, "showModal")).toHaveBeenCalledTimes(1);
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it("preserves the original opener after recovering from a noncancelable close", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await h.render();
    await h.editInstructions();
    instructions().focus();
    dialog().open = false;
    await act(async () => dialog().dispatchEvent(new Event("close")));
    expect(dialog().open).toBe(true);
    expect(document.activeElement?.textContent).toBe("Keep editing");
    await click("Keep editing");
    expect(document.activeElement).toBe(instructions());
    await act(async () => h.root.unmount());
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("returns focus to the control that was focused before the prompt", async () => {
    await h.open();
    await h.editInstructions();
    instructions().focus();
    await escape();
    expect(document.activeElement?.textContent).toBe("Keep editing");
    await click("Keep editing");
    expect(document.activeElement).toBe(instructions());
    const close = h.container.querySelector<HTMLButtonElement>(
      '[aria-label="Close assistant settings"]',
    )!;
    close.focus();
    await act(async () => close.click());
    await click("Keep editing");
    expect(document.activeElement).toBe(close);
  });

  it("falls back to the heading when nothing in the dialog held focus", async () => {
    await h.open();
    await h.editInstructions();
    (document.activeElement as HTMLElement).blur();
    await escape();
    await click("Keep editing");
    expect(document.activeElement).toBe(h.container.querySelector("#assistant-settings-title"));
  });

  it("asks about skills toggled but not yet saved", async () => {
    h.serve("/bots/shared/skills", [{ id: "one", name: "One", description: "", enabled: true }]);
    h.serveWrite("PUT /bots/shared/skills");
    await h.open();
    await escape();
    expect(h.onClose).toHaveBeenCalledTimes(1);
    h.onClose.mockClear();
    await act(async () => h.checkbox("One").click());
    await escape();
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    expect(h.onClose).not.toHaveBeenCalled();
    await click("Keep editing");
    await click("Save changes");
    expect(write).toHaveBeenCalledWith("/bots/shared/skills", { ids: [] }, "PUT");
    await escape();
    expect(h.onClose).toHaveBeenCalledTimes(1);
  });

  it("survives Strict Mode closing and reopening the dialog while it mounts", async () => {
    await act(async () =>
      h.root.render(
        createElement(
          StrictMode,
          null,
          createElement(BotSettings, { bot, bootstrap, onClose: h.onClose, onSaved: h.onSaved }),
        ),
      ),
    );
    await act(async () => {
      await Promise.resolve();
    });
    expect(dialog().open).toBe(true);
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it("returns focus to the rail when the opener was never focused, as in WebKit after a click", async () => {
    const rail = document.createElement("nav");
    rail.className = "bot-rail";
    rail.innerHTML = '<button aria-label="Settings"></button>';
    document.body.append(rail);
    (document.activeElement as HTMLElement | null)?.blur();
    await h.render();
    await act(async () => h.root.unmount());
    expect(document.activeElement).toBe(rail.querySelector("button"));
    rail.remove();
  });

  it("prefers the conversation's assistant button when the opener was never focused", async () => {
    const rail = document.createElement("nav");
    rail.className = "bot-rail";
    rail.innerHTML = '<button aria-label="Settings"></button>';
    const header = document.createElement("header");
    header.innerHTML = '<button class="chat-identity"></button>';
    document.body.append(rail, header);
    (document.activeElement as HTMLElement | null)?.blur();
    await h.render();
    await act(async () => h.root.unmount());
    expect(document.activeElement).toBe(header.querySelector("button"));
    rail.remove();
    header.remove();
  });

  it("skips a fallback control on a screen the phone has made inert", async () => {
    const rail = document.createElement("nav");
    rail.className = "bot-rail";
    rail.innerHTML = '<button aria-label="Settings"></button>';
    const main = document.createElement("main");
    main.setAttribute("inert", "");
    main.innerHTML = '<button class="chat-identity"></button>';
    document.body.append(rail, main);
    (document.activeElement as HTMLElement | null)?.blur();
    await h.render();
    await act(async () => h.root.unmount());
    expect(document.activeElement).toBe(rail.querySelector("button"));
    rail.remove();
    main.remove();
  });

  it("keeps staged skill choices, and the prompt that protects them, across a visit to another section", async () => {
    h.serve("/bots/shared/skills", [{ id: "one", name: "One", description: "", enabled: true }]);
    await h.open();
    await act(async () => h.checkbox("One").click());
    await click("Access");
    vi.mocked(api).mockClear();
    await click("Behavior");
    expect(h.paths()).not.toContain("/bots/shared/skills");
    expect(h.checkbox("One").checked).toBe(false);
    await escape();
    expect(h.container.textContent).toContain("Discard your unsaved changes?");
    expect(h.onClose).not.toHaveBeenCalled();
  });

  it("returns focus to the control that opened it", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await h.render();
    expect(mockOf(HTMLDialogElement.prototype, "showModal")).toHaveBeenCalled();
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => h.root.unmount());
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});

describe("creating an assistant", () => {
  const created: Bot = {
    id: "ranch-hand",
    name: "Ranch hand",
    shared: true,
    model: "test",
    activity: "idle",
    instructions: "",
  };
  // Unlike the shared button helper, a missing button is a valid answer here.
  const button = (text: string) =>
    Array.from(h.container.querySelectorAll("button")).find(
      (item) => (item.getAttribute("aria-label") || item.textContent) === text,
    );
  const title = () => h.container.querySelector("#assistant-settings-title")?.textContent;
  const type = (value: string) =>
    typeInto(h.container.querySelector<HTMLInputElement>("#create-name")!, value);
  const choose = (label: string) =>
    act(async () =>
      Array.from(h.container.querySelectorAll("label"))
        .find((item) => item.textContent?.trim() === label)!
        .querySelector("input")!
        .click(),
    );
  beforeEach(async () => {
    await h.open({ bot: "new", onCreated: h.onCreated });
  });
  const toRole = async (name = "Ranch hand") => {
    await type(name);
    await act(async () => button("Objects")!.click());
    await choose("Cactus");
    await act(async () => button("Next: role and model")!.click());
  };

  it("starts with name and purpose, and hides sections that need an existing assistant", async () => {
    expect(title()).toBe("Name and purpose");
    expect(h.container.querySelector('[aria-label="Settings sections"]')).toBeNull();
    await act(async () => button("Next: role and model")!.click());
    expect(h.container.querySelector('[role="alert"]')?.textContent).toBe(
      "Give your assistant a name.",
    );
    await type(" shared ");
    await act(async () => button("Next: role and model")!.click());
    expect(h.container.querySelector('[role="alert"]')?.textContent).toBe(
      "An assistant with this name already exists. Choose another name.",
    );
    expect(title()).toBe("Name and purpose");
    await toRole();
    expect(title()).toBe("Role and model");
    expect(h.container.textContent).not.toContain("MCP");
    await act(async () => button("Back")!.click());
    // Going back keeps every choice.
    expect(h.container.querySelector<HTMLInputElement>("#create-name")!.value).toBe("Ranch hand");
    expect(
      Array.from(h.container.querySelectorAll("label"))
        .find((item) => item.textContent?.trim() === "Cactus")!
        .querySelector("input")!.checked,
    ).toBe(true);
  });

  it("asks what the assistant is for first and keeps its look optional", async () => {
    const look = h.container.querySelector("details")!;
    expect(look.querySelector("summary")!.textContent).toBe("Change look");
    expect(look.open).toBe(false);
    expect(h.container.querySelector("#assistant-description-label")!.textContent).toBe(
      "What is it for?",
    );
    await typeInto(
      h.container.querySelector<HTMLTextAreaElement>("#assistant-description")!,
      "Plan easy dinners",
    );
    expect(
      h.container.querySelector<HTMLTextAreaElement>("#assistant-description")!.maxLength,
    ).toBe(BOT_LIMITS.description);
    h.serveWrite("POST /bots", created);
    h.serveWrite("PUT /bots/ranch-hand/avatar");
    await toRole();
    expect(h.container.querySelector("#assistant-description")).toBeNull();
    // Nothing is saved yet, so nothing tells the person to save changes.
    expect(h.container.textContent).not.toContain("Save changes");
    await act(async () => button("Create assistant")!.click());
    expect(vi.mocked(write).mock.calls[0]![1]).toMatchObject({ description: "Plan easy dinners" });
  });

  it("creates the assistant, then saves the chosen avatar, then closes", async () => {
    h.serveWrite("POST /bots", created);
    h.serveWrite("PUT /bots/ranch-hand/avatar");
    await toRole();
    await act(async () => button("Create assistant")!.click());
    expect(vi.mocked(write).mock.calls.map(([path, , method]) => [path, method])).toEqual([
      ["/bots", undefined],
      ["/bots/ranch-hand/avatar", "PUT"],
    ]);
    expect(vi.mocked(write).mock.calls[0]![1]).toMatchObject({ name: "Ranch hand", model: "test" });
    expect(vi.mocked(write).mock.calls[0]![1]).not.toHaveProperty("enabledMcpServers");
    expect(vi.mocked(write).mock.calls[1]![1]).toMatchObject({
      mode: "geometric",
      shape: "cactus",
    });
    expect(h.onClose).toHaveBeenCalledTimes(1);
    // The new assistant's chat opens, rather than leaving the person where they were.
    expect(h.onCreated).toHaveBeenCalledWith("ranch-hand");
    expect(h.onSaved).toHaveBeenCalled();
  });

  it("shows a counter near the instructions limit and blocks creation when over without truncating", async () => {
    await toRole();
    const field = h.container.querySelector<HTMLTextAreaElement>("#assistant-instructions")!;
    expect(field.getAttribute("maxlength")).toBeNull();
    expect(h.container.querySelector("#assistant-instructions-limit")).toBeNull();

    await typeInto(field, "a".repeat(45_000));
    expect(h.container.querySelector("#assistant-instructions-limit")?.textContent).toBe(
      "45,000 of 50,000 characters",
    );
    expect(button("Create assistant")!.disabled).toBe(false);

    await typeInto(field, "a".repeat(BOT_LIMITS.instructions + 1));
    expect(field.value.length).toBe(BOT_LIMITS.instructions + 1);
    const note = h.container.querySelector("#assistant-instructions-limit")!;
    expect(note.getAttribute("role")).toBe("alert");
    expect(note.textContent).toBe(
      "Instructions are 1 character over the 50,000 limit. Shorten the text to save.",
    );
    expect(button("Create assistant")!.disabled).toBe(true);
  });

  it("retries a failed default avatar instead of treating it as already saved", async () => {
    let avatarFails = true;
    h.serveWrite("POST /bots", created);
    h.serveWrite("PUT /bots/ranch-hand/avatar", () => {
      if (avatarFails) throw new Error("The server is restarting.");
      return {};
    });
    await type("Ranch hand");
    await act(async () => button("Next: role and model")!.click());
    await act(async () => button("Create assistant")!.click());
    expect(h.container.querySelector(".avatar-failure")).not.toBeNull();
    avatarFails = false;
    vi.mocked(write).mockClear();
    await act(async () => button("Retry avatar")!.click());
    expect(vi.mocked(write).mock.calls.map(([path, , method]) => [path, method])).toEqual([
      ["/bots/ranch-hand/avatar", "PUT"],
    ]);
    expect(h.container.querySelector(".avatar-failure")).toBeNull();
  });

  it("keeps the avatar to retry, editing the created assistant, when only the avatar fails", async () => {
    let avatarFails = true;
    h.serveWrite("POST /bots", created);
    h.serveWrite("PUT /bots/ranch-hand/avatar", () => {
      if (avatarFails) throw new Error("The server is restarting.");
      return {};
    });
    await toRole();
    await act(async () => button("Create assistant")!.click());
    expect(h.onClose).not.toHaveBeenCalled();
    expect(h.onSaved).toHaveBeenCalled();
    expect(title()).toBe("Ranch hand");
    expect(h.container.querySelector(".avatar-failure")?.textContent).toContain(
      "Ranch hand was created, but its avatar didn't save: The server is restarting.",
    );
    // Now it exists, so its sections appear, opened on the Profile that holds its avatar.
    expect(
      h.container.querySelector('[aria-label="Settings sections"] [aria-current="page"]')
        ?.textContent,
    ).toBe("Profile");
    avatarFails = false;
    await act(async () => button("Retry avatar")!.click());
    expect(vi.mocked(write).mock.calls.filter(([path]) => path === "/bots")).toHaveLength(1);
    expect(vi.mocked(write).mock.lastCall).toEqual([
      "/bots/ranch-hand/avatar",
      expect.objectContaining({ mode: "geometric", shape: "cactus" }),
      "PUT",
    ]);
    expect(h.container.querySelector(".avatar-failure")).toBeNull();
    expect(
      h.container.querySelector('[data-slot="form-message"][role="status"]')?.textContent,
    ).toBe("Saved");
  });

  it("preserves server-defaulted enabledMcpServers when editing after a failed avatar save", async () => {
    h.serveWrite("POST /bots", { ...created, enabledMcpServers: ["wildbots"] });
    h.serveWrite("PUT /bots/ranch-hand/avatar", () => {
      throw new Error("Avatar service unavailable.");
    });
    await toRole();
    await act(async () => button("Create assistant")!.click());
    expect(vi.mocked(write).mock.calls[0]![1]).not.toHaveProperty("enabledMcpServers");
    vi.mocked(write).mockClear();
    h.serveWrite("PATCH /bots/ranch-hand");
    h.serveWrite("PUT /bots/ranch-hand/avatar");
    await typeInto(h.container.querySelector<HTMLInputElement>("#assistant-name")!, "Ranch helper");
    await click("Save changes");
    expect(write).toHaveBeenCalledWith(
      "/bots/ranch-hand",
      expect.objectContaining({ name: "Ranch helper", enabledMcpServers: ["wildbots"] }),
      "PATCH",
    );
  });
});

describe("existing assistant portraits", () => {
  const choose = async (name: string) => {
    const label = [...h.container.querySelectorAll("label")].find(
      (item) => item.textContent?.trim() === name,
    )!;
    await act(async () => label.querySelector("input")!.click());
  };
  const supported = {
    ...bootstrap,
    capabilities: {
      ...bootstrap.capabilities,
      uploads: { supported: true },
      portraitGeneration: { supported: true },
    },
  };
  beforeEach(async () => {
    await h.render({ bootstrap: supported });
    await choose("Portrait");
    vi.mocked(api).mockClear();
  });
  const upload = async (file: File) => {
    const input = h.container.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    Object.defineProperty(input, "value", {
      configurable: true,
      writable: true,
      value: "C:\\fakepath\\portrait.png",
    });
    await act(async () => input.dispatchEvent(new Event("change", { bubbles: true })));
    return input;
  };
  it("blocks Save changes until the portrait has an image, and says why", async () => {
    expect(h.saveButton().disabled).toBe(true);
    expect(h.container.querySelector(".settings-save-actions")?.textContent).toContain(
      "Upload a portrait before saving.",
    );
  });
  it("shows compression failures without submitting or enabling Save", async () => {
    const file = new File(["bad"], "portrait.png", { type: "image/png" });
    vi.mocked(preparePortrait).mockRejectedValueOnce(
      new Error("Choose a PNG, JPEG, or WebP portrait no larger than 15 MB."),
    );
    await upload(file);
    expect(api).not.toHaveBeenCalled();
    expect(h.container.textContent).toContain(
      "Choose a PNG, JPEG, or WebP portrait no larger than 15 MB.",
    );
    expect(h.saveButton().disabled).toBe(true);
  });
  it("uploads the prepared portrait rather than the original photo", async () => {
    const compressed = new File(["compressed"], "portrait.png", { type: "image/png" });
    vi.mocked(preparePortrait).mockResolvedValueOnce(compressed);
    h.serve("POST /bots/shared/uploads", { id: "portrait-1" });
    await upload(new File(["original"], "photo.jpg", { type: "image/jpeg" }));
    const options = vi.mocked(api).mock.calls.at(-1)![1]!;
    const uploaded = (options.body as FormData).get("file") as File;
    expect(uploaded.name).toBe("portrait.png");
    expect(uploaded.type).toBe("image/png");
    expect(uploaded.size).toBe(compressed.size);
  });
  it("clears the file input after failure so choosing the same file can retry", async () => {
    vi.mocked(api).mockRejectedValueOnce(new Error("Upload interrupted."));
    const file = new File(["png"], "portrait.png", { type: "image/png" });
    const input = await upload(file);
    expect(input.value).toBe("");
    expect(h.container.textContent).toContain("Upload interrupted.");
    vi.mocked(api).mockResolvedValueOnce({ id: "portrait-1" });
    h.serveWrite("PUT /bots/shared/avatar");
    await upload(file);
    await click("Save changes");
    expect(write).toHaveBeenLastCalledWith(
      "/bots/shared/avatar",
      { mode: "portrait", src: "/api/files/portrait-1", origin: "uploaded" },
      "PUT",
    );
  });
});
