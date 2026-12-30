// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatCombo,
  matchCombo,
  shortcutCandidates,
  shortcuts,
  shortcutsByKey,
  useShortcuts,
  type ShortcutHandlers,
  type ShortcutId,
} from "../../src/app/shortcuts";
import { ShortcutsDialog } from "../../src/app/ShortcutsDialog";
import { mountRoot, type Mount } from "../ui-harness";

// The app's one keydown listener runs for every key typed anywhere, including each character in the
// message box. Typing must not scan the table or query the DOM for open dialogs.
let mount: Mount;
let query: ReturnType<typeof vi.spyOn>;
const ids = Object.keys(shortcuts) as ShortcutId[];
const bound = ids.filter((id) => !shortcuts[id].external);
type Handler = (match: { digit?: number }) => boolean | void;
let handlers: Record<ShortcutId, ReturnType<typeof vi.fn<Handler>>>;

function Host({ on }: { on: ShortcutHandlers }) {
  useShortcuts(on);
  return createElement("textarea", { id: "field" });
}

beforeEach(async () => {
  // jsdom reports no Apple platform, so the shortcut modifier is Control.
  mount = mountRoot();
  handlers = Object.fromEntries(ids.map((id) => [id, vi.fn<Handler>()])) as typeof handlers;
  await mount.render(createElement(Host, { on: handlers }));
  query = vi.spyOn(document, "querySelector");
});
afterEach(() => {
  query.mockRestore();
  document.querySelectorAll("dialog").forEach((dialog) => dialog.remove());
});

const field = () => mount.container.querySelector<HTMLTextAreaElement>("#field")!;
const press = async (target: EventTarget, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => {
    target.dispatchEvent(event);
  });
  return event;
};
// A key event that is exactly this shortcut, on a platform where the modifier is Control.
const eventFor = (id: ShortcutId): KeyboardEventInit => {
  const info = shortcuts[id];
  const key = info.key === "1-9" ? "3" : info.key;
  return {
    key,
    code: info.key === "1-9" ? "Digit3" : "",
    ctrlKey: !!info.mod,
    shiftKey: !!info.shift,
    altKey: !!info.alt,
  };
};

describe("the shortcut index", () => {
  it("files every bound shortcut under its key, each digit for the pinned range, and leaves out external ones", () => {
    for (const id of bound) {
      const keys =
        shortcuts[id].key === "1-9" ? ["1", "5", "9"] : [shortcuts[id].key.toLowerCase()];
      for (const key of keys) expect(shortcutsByKey.get(key)).toContain(id);
    }
    expect([...shortcutsByKey.values()].flat()).not.toContain("find");
    expect(shortcutCandidates({ key: "q", code: "KeyQ" })).toBeUndefined();
    expect(shortcutCandidates({ key: "Enter", code: "Enter" })).toBeUndefined();
  });

  it("finds the pinned shortcut by physical digit on a layout that types a symbol there", () => {
    expect(shortcutCandidates({ key: "&", code: "Digit1" })).toEqual(["pinned"]);
    expect(shortcutCandidates({ key: "K", code: "KeyK" })).toEqual(["palette"]);
  });
});

describe("the keydown listener", () => {
  it("returns before the open-dialog query for plain typing in the message box", async () => {
    for (const key of [
      "Is the north gate latched".split(""),
      "Enter",
      "Backspace",
      "ArrowLeft",
      "Shift",
    ].flat())
      await press(field(), { key });
    // Keys that are shortcuts with a modifier stay plain typing without it.
    for (const key of ["k", "a", "l", "z", ".", "1"]) await press(field(), { key });
    expect(query).not.toHaveBeenCalled();
    for (const id of ids) expect(handlers[id]).not.toHaveBeenCalled();
  });

  it("leaves Escape alone for the dialog or field that owns it", async () => {
    const event = await press(field(), { key: "Escape" });
    expect(event.defaultPrevented).toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it.each(bound)("still runs %s, checking for an open dialog only then", async (id) => {
    const target = shortcuts[id].inFields ? field() : document.body;
    const event = await press(target, eventFor(id));
    expect(handlers[id]).toHaveBeenCalledOnce();
    if (shortcuts[id].key === "1-9") expect(handlers[id]).toHaveBeenCalledWith({ digit: 3 });
    expect(event.defaultPrevented).toBe(true);
    expect(query).toHaveBeenCalledExactlyOnceWith("dialog[open]:not(.command-palette)");
  });

  it("matches the same events as checking every shortcut in table order", async () => {
    const samples: KeyboardEventInit[] = [
      ...bound.map(eventFor),
      { key: "?", shiftKey: true },
      { key: "/", ctrlKey: true },
      { key: "!", code: "Digit1", ctrlKey: true, shiftKey: true },
      { key: "ArrowUp", altKey: true, shiftKey: true },
      { key: "L", ctrlKey: true, shiftKey: true },
    ];
    for (const init of samples) {
      const event = new KeyboardEvent("keydown", { ...init });
      Object.defineProperty(event, "target", { value: document.body });
      const scanned = bound.find((id) => matchCombo(event, shortcuts[id], false));
      const indexed = (shortcutCandidates(event) ?? []).find((id) =>
        matchCombo(event, shortcuts[id], false),
      );
      expect(indexed).toBe(scanned);
    }
  });

  it("waits while a modal dialog other than the palette is open", async () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    const event = await press(field(), eventFor("palette"));
    expect(handlers.palette).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(false);
    dialog.className = "command-palette";
    await press(field(), eventFor("palette"));
    expect(handlers.palette).toHaveBeenCalledOnce();
  });

  it("keeps a key's normal meaning when its handler declines", async () => {
    handlers.undo.mockReturnValue(false);
    const event = await press(document.body, eventFor("undo"));
    expect(handlers.undo).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(false);
  });

  it("ignores keys an input method is composing", async () => {
    await press(field(), { ...eventFor("palette"), isComposing: true });
    expect(handlers.palette).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });
});

describe("power-user keyboard shortcuts", () => {
  const key = (init: KeyboardEventInit & { target?: EventTarget }) => {
    const event = new KeyboardEvent("keydown", init);
    if (init.target) Object.defineProperty(event, "target", { value: init.target });
    return event;
  };

  it("matches focusComposer, jumpLatest, artifacts, and prevTurn/nextTurn with shift and alt support", () => {
    const field = document.createElement("textarea");
    expect(
      matchCombo(key({ key: "/", target: document.body }), shortcuts.focusComposer, true),
    ).toEqual({});
    expect(matchCombo(key({ key: "/", target: field }), shortcuts.focusComposer, true)).toBe(false);

    expect(
      matchCombo(key({ key: "L", metaKey: true, shiftKey: true }), shortcuts.jumpLatest, true),
    ).toEqual({});
    expect(matchCombo(key({ key: "l", metaKey: true }), shortcuts.jumpLatest, true)).toBe(false);
    expect(
      matchCombo(key({ key: "l", ctrlKey: true, shiftKey: true }), shortcuts.jumpLatest, false),
    ).toEqual({});

    expect(
      matchCombo(key({ key: "a", metaKey: true, shiftKey: true }), shortcuts.artifacts, true),
    ).toEqual({});
    expect(matchCombo(key({ key: "a", metaKey: true }), shortcuts.artifacts, true)).toBe(false);

    expect(
      matchCombo(
        key({ key: "ArrowUp", altKey: true, target: document.body }),
        shortcuts.prevTurn,
        true,
      ),
    ).toEqual({});
    expect(
      matchCombo(key({ key: "ArrowUp", altKey: true, target: field }), shortcuts.prevTurn, true),
    ).toBe(false);
    expect(
      matchCombo(
        key({ key: "ArrowDown", altKey: true, target: document.body }),
        shortcuts.nextTurn,
        false,
      ),
    ).toEqual({});
  });

  it("formats shift and alt combos cleanly for Apple and non-Apple platforms and lists them in ShortcutsDialog", async () => {
    expect(formatCombo(shortcuts.focusComposer, true)).toBe("/");
    expect(formatCombo(shortcuts.jumpLatest, true)).toBe("⇧⌘L");
    expect(formatCombo(shortcuts.jumpLatest, false)).toBe("Ctrl+Shift+L");
    expect(formatCombo(shortcuts.artifacts, true)).toBe("⇧⌘A");
    expect(formatCombo(shortcuts.artifacts, false)).toBe("Ctrl+Shift+A");
    expect(formatCombo(shortcuts.prevTurn, true)).toBe("⌥↑");
    expect(formatCombo(shortcuts.prevTurn, false)).toBe("Alt+↑");
    expect(formatCombo(shortcuts.nextTurn, true)).toBe("⌥↓");
    expect(formatCombo(shortcuts.nextTurn, false)).toBe("Alt+↓");

    const dialogMount = mountRoot();
    await dialogMount.render(createElement(ShortcutsDialog, { onClose: () => {} }));
    const labels = [...document.body.querySelectorAll(".shortcuts-dialog .shortcut-row dt")].map(
      (node) => node.textContent,
    );
    expect(labels).toContain("Focus the message box");
    expect(labels).toContain("Jump to the latest message");
    expect(labels).toContain("Open outputs for this assistant");
    expect(labels).toContain("Scroll to the previous turn");
    expect(labels).toContain("Scroll to the next turn");
    await act(async () => dialogMount.root.unmount());
  });
});
