// @vitest-environment jsdom
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../../src/client-api";
import { PreferencesDialog } from "../../src/app/PreferencesDialog";
import { defaultPreferences, type Bootstrap, type Preferences } from "../../src/shared/types";
import type { ComponentProps } from "react";
import { button, mountRoot, reducedMotionOnly, stubMatchMedia, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest({
    ...(await original<typeof import("../../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);

let root: Root;
let container: HTMLDivElement;
let props: ComponentProps<typeof PreferencesDialog>;
let saved: Preferences[];
beforeEach(() => {
  vi.mocked(api)
    .mockReset()
    .mockImplementation(async (path) => {
      if (path === "/mac/devices") return { available: false, devices: [] };
      throw new Error("Unexpected request " + path);
    });
  ({ container, root } = mountRoot());
  stubMatchMedia(reducedMotionOnly);
  saved = [];
  props = {
    boot: {
      user: { id: "one", name: "One", email: "one@example.test" },
      preferences: {
        ...defaultPreferences,
        followBots: ["ranch"],
        sections: [
          { id: "house", name: "Around the house", botIds: ["ranch", "kitchen"] },
          { id: "kids", name: "Kids", botIds: [] },
        ],
      },
      bots: [
        { id: "ranch", name: "Ranch hand", activity: "idle", shared: true, model: "m" },
        { id: "kitchen", name: "Kitchen", activity: "idle", shared: true, model: "m" },
        { id: "homework", name: "Homework helper", activity: "idle", shared: false, model: "m" },
      ],
      connection: { connected: true, version: "0123456789abcdef0123456789abcdef01234567" },
    } as Bootstrap,
    // Like the session: each edit runs on the preferences on screen and its result goes on screen at
    // once, while its save stays on its way, like a slow network.
    editPreferences: vi.fn((edit: (value: Preferences) => Preferences) => {
      const before = props.boot.preferences;
      const next = edit(before);
      if (next === before) return Promise.resolve("unchanged" as const);
      saved.push(next);
      props = { ...props, boot: { ...props.boot, preferences: next } };
      root.render(createElement(PreferencesDialog, props));
      return new Promise<never>(() => {});
    }),
    notifications: { busy: false } as ComponentProps<typeof PreferencesDialog>["notifications"],
    installEvent: null,
    notice: "",
    onClose: vi.fn(),
    onSignOut: vi.fn(),
    onComputer: vi.fn(),
    onShortcuts: vi.fn(),
  };
});
const render = () => act(async () => root.render(createElement(PreferencesDialog, props)));
const choice = (name: string) =>
  Array.from(container.querySelectorAll<HTMLLabelElement>(".bot-choice"))
    .find((item) => item.querySelector(".row-label")?.textContent === name)!
    .querySelector("input")!;
const title = () => container.querySelector("#settings-title")?.textContent;

it("drops last-known Mac names when another member opens settings and their read fails", async () => {
  vi.mocked(api).mockResolvedValueOnce({
    available: true,
    devices: [{ id: "studio", name: "One’s Mac", online: true }],
  });
  await render();
  expect(container.textContent).toContain("One’s Mac");
  vi.mocked(api).mockRejectedValueOnce(new Error("Offline"));
  props.boot = { ...props.boot, user: { ...props.boot.user, id: "two", name: "Two" } };
  await render();
  expect(container.textContent).toContain("Couldn’t load Macs");
  expect(container.textContent).not.toContain("One’s Mac");
});

it("puts everyday settings first and the technical ones under Advanced", async () => {
  props.onChooseMain = vi.fn();
  props.onIntegrations = vi.fn();
  await render();
  const shown = [
    ...container.querySelectorAll(".sheet-body .settings-heading, .sheet-body .row-label"),
  ].map((item) => item.textContent);
  const order = [
    "Main assistant",
    "Display",
    "Notifications on all your devices",
    "Home sections",
    "Advanced",
    "Model accounts",
    "Computer",
    "Integrations & MCP",
    "Signed-in devices",
    "Sign out",
  ].map((name) => shown.indexOf(name));
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});

describe("home sections", () => {
  it("keeps Add usable: an empty name explains itself, and a typed one adds the section", async () => {
    await render();
    const add = button("Add");
    expect(add.disabled).toBe(false);
    await act(async () => add.click());
    expect(props.editPreferences).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Enter a section name.");
    expect(document.activeElement).toBe(container.querySelector('[aria-label="New section name"]'));
    await typeInto(container.querySelector('[aria-label="New section name"]')!, "  Chores ");
    await act(async () => add.click());
    expect(saved.at(-1)!.sections.map((section) => section.name)).toEqual([
      "Around the house",
      "Kids",
      "Chores",
    ]);
    expect(
      container.querySelector<HTMLInputElement>('[aria-label="New section name"]')!.value,
    ).toBe("");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });

  it("lists sections with counts, reorders them, and opens one multi-select per section", async () => {
    await render();
    expect(
      Array.from(container.querySelectorAll(".section-open small")).map((item) => item.textContent),
    ).toEqual(["2 assistants", "No assistants yet"]);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Move Kids up"]')!.click(),
    );
    expect(saved.at(-1)!.sections.map((section) => section.id)).toEqual(["kids", "house"]);
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
    );
    expect(title()).toBe("Kids");
    expect(container.querySelectorAll(".bot-choice")).toHaveLength(3);
    expect(choice("Ranch hand").closest("label")!.textContent).toContain("In Around the house");
    await act(async () => choice("Ranch hand").click());
    // One section per assistant: choosing it here takes it out of the other.
    expect(saved.at(-1)!.sections).toEqual([
      { id: "kids", name: "Kids", botIds: ["ranch"] },
      { id: "house", name: "Around the house", botIds: ["kitchen"] },
    ]);
    await act(async () => button("Delete section").click());
    const confirm = container.querySelector('[role="alertdialog"]')!;
    await act(async () => button("Delete section", confirm).click());
    expect(saved.at(-1)!.sections).toEqual([
      { id: "house", name: "Around the house", botIds: ["kitchen"] },
    ]);
    expect(title()).toBe("Settings");
  });

  it("keeps a section on cancel and only deletes after confirmation", async () => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
    );
    await act(async () => button("Delete section").click());
    expect(saved).toHaveLength(0);
    expect(document.activeElement?.textContent).toBe("Keep section");
    await act(async () => button("Keep section").click());
    expect(title()).toBe("Kids");
    expect(saved).toHaveLength(0);
    expect(container.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it.each(["back", "escape"])(
    "saves a typed rename on %s, but keeps an invalid name open",
    async (method) => {
      await render();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
      );
      const name = container.querySelector<HTMLInputElement>('[aria-label="Section name"]')!;
      const leave = () =>
        act(async () => {
          if (method === "back")
            container.querySelector<HTMLButtonElement>('[aria-label="Back to settings"]')!.click();
          else
            container
              .querySelector("dialog")!
              .dispatchEvent(new Event("cancel", { cancelable: true }));
        });
      await typeInto(name, "Around the house");
      await leave();
      expect(title()).toBe("Kids");
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(
        "already have a section",
      );
      expect(saved).toHaveLength(0);
      await typeInto(name, "Family");
      await leave();
      expect(title()).toBe("Settings");
      expect(saved.at(-1)!.sections[1]!.name).toBe("Family");
      expect(props.onClose).not.toHaveBeenCalled();
    },
  );

  it("discards an invalid local rename without changing the saved section", async () => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
    );
    const name = container.querySelector<HTMLInputElement>('[aria-label="Section name"]')!;
    await typeInto(name, "Around the house");
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Back to settings"]')!.click(),
    );
    await act(async () => button("Keep original name").click());
    expect(name.value).toBe("Kids");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Back to settings"]')!.click(),
    );
    expect(title()).toBe("Settings");
    expect(saved).toHaveLength(0);
  });

  // The screen's copy changes under an open section page: another tab renames it, or a refused rename goes back.
  // The field saves on Back only what the person typed since it was last in step with the screen.
  const shownWith = (name: string) =>
    act(async () => {
      props = {
        ...props,
        boot: {
          ...props.boot,
          preferences: {
            ...props.boot.preferences,
            sections: props.boot.preferences.sections.map((section) =>
              section.id === "kids" ? { ...section, name } : section,
            ),
          },
        },
      };
      root.render(createElement(PreferencesDialog, props));
    });
  const back = () =>
    act(async () =>
      container.querySelector<HTMLButtonElement>('[aria-label="Back to settings"]')!.click(),
    );
  it("keeps an untouched name in step with the screen, so Back never writes over another tab's rename", async () => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
    );
    await shownWith("Little ones");
    expect(container.querySelector<HTMLInputElement>('[aria-label="Section name"]')!.value).toBe(
      "Little ones",
    );
    await back();
    expect(title()).toBe("Settings");
    expect(saved).toHaveLength(0);
  });

  it("puts a refused rename's field back to the screen's name and does not send it again on Back", async () => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
    );
    const name = container.querySelector<HTMLInputElement>('[aria-label="Section name"]')!;
    await typeInto(name, "Barn");
    await act(async () => button("Rename").click());
    expect(saved.at(-1)!.sections[1]!.name).toBe("Barn");
    // The session takes the refused rename back off the screen.
    await shownWith("Kids");
    expect(name.value).toBe("Kids");
    await back();
    expect(saved).toHaveLength(1);
  });

  it.each(["Around the house", "Family"])(
    "finishes a forced native close with draft %s",
    async (value) => {
      await render();
      await act(async () =>
        container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
      );
      await typeInto(
        container.querySelector<HTMLInputElement>('[aria-label="Section name"]')!,
        value,
      );
      await act(async () => {
        const dialog = container.querySelector("dialog")!;
        dialog.dispatchEvent(new Event("cancel", { cancelable: false }));
        dialog.close();
        dialog.dispatchEvent(new Event("close"));
      });
      expect(props.onClose).toHaveBeenCalledTimes(1);
      if (value === "Family") expect(saved.at(-1)!.sections[1]!.name).toBe("Family");
      else expect(saved).toHaveLength(0);
    },
  );

  it("explains pinned members and stops adding at the section limit", async () => {
    props.boot.preferences = {
      ...props.boot.preferences,
      favorites: ["ranch"],
      sections: Array.from({ length: 30 }, (_, n) => ({
        id: `s${n}`,
        name: `Section ${n}`,
        botIds: n ? [] : ["ranch", "kitchen"],
      })),
    };
    await render();
    expect(container.querySelector(".section-open small")?.textContent).toBe(
      "2 assistants · 1 pinned",
    );
    expect(container.querySelector('[aria-label="New section name"]')).toBeNull();
    expect(container.textContent).toContain("most sections home can show (30)");
    expect(props.editPreferences).not.toHaveBeenCalled();
  });

  it("renames a section and refuses a duplicate name", async () => {
    await render();
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-opens="section:kids"]')!.click(),
    );
    const name = container.querySelector<HTMLInputElement>('[aria-label="Section name"]')!;
    await typeInto(name, "around the HOUSE");
    await act(async () => button("Rename").click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "You already have a section called around the HOUSE.",
    );
    expect(props.editPreferences).not.toHaveBeenCalled();
    await typeInto(name, "Family");
    await act(async () => button("Rename").click());
    expect(saved.at(-1)!.sections[1]).toEqual({ id: "kids", name: "Family", botIds: [] });
    expect(title()).toBe("Family");
  });
});

describe("following", () => {
  it("summarizes followed assistants in one row and edits them in one list, without losing quick taps", async () => {
    await render();
    expect(container.textContent).not.toContain("Follow all activity");
    const row = button("Following 1 assistantChoose whose activity you want to follow");
    await act(async () => row.click());
    expect(title()).toBe("Following");
    expect(choice("Ranch hand").checked).toBe(true);
    // Neither save has finished; the second tap must build on the first.
    await act(async () => choice("Kitchen").click());
    await act(async () => choice("Ranch hand").click());
    expect(saved.map((value) => value.followBots)).toEqual([["ranch", "kitchen"], ["kitchen"]]);
    expect(choice("Kitchen").checked).toBe(true);
    expect(choice("Ranch hand").checked).toBe(false);
    // Escape goes back a page before it closes Settings.
    await act(async () =>
      container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })),
    );
    expect(title()).toBe("Settings");
    expect(props.onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(container.querySelector('[data-opens="following"]'));
  });
});

describe("opened at the sign-out question", () => {
  /** Native dialogs stack in the order they open, so the last one open is the one on top. */
  const trackTopLayer = () => {
    const stack: HTMLDialogElement[] = [];
    Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
        stack.push(this);
      },
    });
    Object.defineProperty(HTMLDialogElement.prototype, "close", {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
        stack.splice(stack.indexOf(this), 1);
      },
    });
    return stack;
  };

  it("puts the confirmation above the sheet and focuses its default answer", async () => {
    const stack = trackTopLayer();
    props.destination = { kind: "signout" };
    await render();
    expect(stack.map((dialog) => dialog.getAttribute("role") ?? "sheet")).toEqual([
      "sheet",
      "alertdialog",
    ]);
    const confirmation = stack.at(-1)!;
    expect(confirmation.querySelector("h2")?.textContent).toBe("Sign out?");
    expect(document.activeElement).toBe(confirmation.querySelector("[data-confirm-default]"));
    expect(props.onSignOut).not.toHaveBeenCalled();
  });

  it("holds the sign-out question busy and reports a refusal inside it", async () => {
    const stack = trackTopLayer();
    props.destination = { kind: "signout" };
    let fail!: () => void;
    props.onSignOut = () =>
      new Promise((_resolve, reject) => {
        fail = () => reject(new Error("refused"));
      });
    await render();
    const confirmation = stack.at(-1)!;
    await act(async () => button("Sign out", confirmation).click());
    expect(button("Signing out…", confirmation).disabled).toBe(true);
    expect(button("Stay signed in", confirmation).disabled).toBe(true);
    await act(async () => confirmation.dispatchEvent(new Event("cancel", { cancelable: true })));
    expect(confirmation.open).toBe(true);
    await act(async () => fail());
    expect(confirmation.querySelector("[role=alert]")?.textContent).toContain(
      "You’re still signed in. Try again.",
    );
    expect(button("Sign out", confirmation).disabled).toBe(false);
  });

  it("offers a way back for this member's unsynced work only", async () => {
    const stack = trackTopLayer();
    props.destination = { kind: "signout" };
    localStorage.setItem(
      "agent-interface:draft:two:ranch",
      JSON.stringify({ text: "Private", dirty: true }),
    );
    localStorage.setItem(
      "agent-interface:draft:one:ranch",
      JSON.stringify({ text: "Saved", dirty: false }),
    );
    localStorage.setItem(
      "agent-interface:form-reply:one:ranch:msg:form",
      JSON.stringify({ state: "sent", answers: { x: "Done" } }),
    );
    await render();
    const confirmation = stack.at(-1)!;
    expect(confirmation.textContent).not.toContain("Unsynced");
    localStorage.setItem(
      "agent-interface:form-reply:one:ranch:msg:form",
      JSON.stringify({ state: "editing", answers: { x: "Draft" } }),
    );
    await render();
    expect(confirmation.textContent).toContain("Unsynced");
    await act(async () => button("Back to work", confirmation).click());
    expect(props.onClose).toHaveBeenCalled();
    expect(props.onSignOut).not.toHaveBeenCalled();
    localStorage.clear();
  });

  it("returns to the sheet's Sign out row when the question is declined", async () => {
    const stack = trackTopLayer();
    props.destination = { kind: "signout" };
    await render();
    await act(async () => button("Stay signed in").click());
    expect(stack).toHaveLength(1);
    expect(document.activeElement?.id).toBe("settings-signout");
  });

  it("opens the sheet alone, with its title focused, for any other destination", async () => {
    const stack = trackTopLayer();
    await render();
    expect(stack).toHaveLength(1);
    expect(document.activeElement?.id).toBe("settings-title");
  });
});

describe("keyboard shortcuts row", () => {
  const row = () =>
    Array.from(container.querySelectorAll<HTMLButtonElement>("button.settings-row")).find(
      (item) => item.querySelector(".row-label")?.textContent === "Keyboard shortcuts",
    )!;

  it("hints at the palette shortcut only where a mouse or trackpad suggests a keyboard, and stays reachable", async () => {
    await render();
    expect(row().querySelector("small")).toBeNull();
    await act(async () => row().click());
    expect(props.onShortcuts).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    ({ container, root } = mountRoot());
    stubMatchMedia((query) => query === "(any-pointer: fine)");
    vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    await render();
    expect(row().querySelector("small")?.textContent).toBe("Press ⌘K for the command palette");
  });

  it("names Ctrl rather than Command away from Apple platforms", async () => {
    stubMatchMedia((query) => query === "(any-pointer: fine)");
    vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    await render();
    expect(row().querySelector("small")?.textContent).toBe("Press Ctrl+K for the command palette");
  });
});

it.each(["quietStart", "quietEnd"] as const)(
  "refuses an equal %s locally, then accepts a corrected quiet-hours value",
  async (field) => {
    props.boot.preferences.notifications = {
      timezone: "America/Chicago",
      batchMinutes: 5,
      quietStart: "22:00",
      quietEnd: "07:00",
    };
    await render();
    const input =
      container.querySelectorAll<HTMLInputElement>('input[type="time"]')[
        field === "quietStart" ? 0 : 1
      ]!;
    input.focus();
    const equalValue = field === "quietStart" ? "07:00" : "22:00";
    await typeInto(input, equalValue);
    await act(async () => input.blur());
    expect(saved).toHaveLength(0);
    expect(input.value).toBe(equalValue);
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Start and end times can't match.",
    );
    for (const fieldInput of container.querySelectorAll('input[type="time"]')) {
      expect(fieldInput.getAttribute("aria-invalid")).toBe("true");
      expect(fieldInput.getAttribute("aria-describedby")).toBe("quiet-hours-error");
    }
    input.focus();
    await typeInto(input, "08:00");
    await act(async () => input.blur());
    expect(saved.at(-1)?.notifications?.[field]).toBe("08:00");
    expect(container.querySelector('[role="alert"]')).toBeNull();
  },
);

it("keeps both quiet-hours fields mounted when From is cleared and saves on blur", async () => {
  props.boot.preferences.notifications = {
    timezone: "America/Chicago",
    batchMinutes: 5,
    quietStart: "22:00",
    quietEnd: "07:00",
  };
  await render();
  const from = container.querySelectorAll<HTMLInputElement>('input[type="time"]')[0]!;
  from.focus();
  await typeInto(from, "");
  expect(saved).toHaveLength(0);
  expect(container.querySelectorAll('input[type="time"]')).toHaveLength(2);
  await typeInto(from, "21:30");
  expect(saved).toHaveLength(0);
  await act(async () => from.blur());
  expect(saved).toHaveLength(1);
  expect(saved[0]?.notifications?.quietStart).toBe("21:30");
});

it("saves a refused quiet-hours time once the other time makes it valid", async () => {
  props.boot.preferences.notifications = {
    timezone: "America/Chicago",
    batchMinutes: 5,
    quietStart: "22:00",
    quietEnd: "07:00",
  };
  await render();
  const timeInputs = container.querySelectorAll<HTMLInputElement>('input[type="time"]');
  const from = timeInputs[0]!;
  const until = timeInputs[1]!;
  until.focus();
  await typeInto(until, "22:00");
  await act(async () => until.blur());
  expect(saved).toHaveLength(0);

  from.focus();
  await typeInto(from, "21:00");
  await act(async () => from.blur());
  const savedNotifications = saved.at(-1)!.notifications;
  const { notifications: _prevNotifications, ...restPreferences } = props.boot.preferences;
  props.boot = {
    ...props.boot,
    preferences: {
      ...restPreferences,
      ...(savedNotifications !== undefined ? { notifications: savedNotifications } : {}),
    },
  };
  await render();
  expect(saved.at(-1)?.notifications).toMatchObject({ quietStart: "21:00", quietEnd: "22:00" });
  expect(until.value).toBe("22:00");
  expect(container.querySelector('[role="alert"]')).toBeNull();
});
