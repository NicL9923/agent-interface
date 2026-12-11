import { useEffect, useInsertionEffect, useRef } from "react";

/**
 * Keyboard shortcuts in one place: the help dialog, palette hints and tooltips read the same
 * table the listener matches against, so a binding cannot drift from what the app says it is.
 */
export type ShortcutId =
  | "palette"
  | "pinned"
  | "stop"
  | "find"
  | "undo"
  | "help"
  | "focusComposer"
  | "jumpLatest"
  | "artifacts"
  | "prevTurn"
  | "nextTurn";
export type Combo = {
  /** `event.key`, compared case-insensitively. "1-9" matches any digit 1 to 9. */
  key: string;
  /** Command on Apple platforms, Control elsewhere. */
  mod?: boolean;
  /** Shift modifier. */
  shift?: boolean;
  /** Option on Apple platforms, Alt elsewhere. */
  alt?: boolean;
  /** Also fires while typing in a field. Others leave typing alone. */
  inFields?: boolean;
};
export type ShortcutInfo = Combo & {
  label: string;
  /** Listed in help but bound elsewhere. */ external?: boolean;
};

export const shortcuts: Record<ShortcutId, ShortcutInfo> = {
  palette: { key: "k", mod: true, inFields: true, label: "Open the command palette" },
  pinned: { key: "1-9", mod: true, inFields: true, label: "Open a pinned assistant" },
  stop: { key: ".", mod: true, inFields: true, label: "Stop the current response" },
  find: { key: "f", mod: true, inFields: true, label: "Find in this chat", external: true },
  focusComposer: { key: "/", label: "Focus the message box" },
  jumpLatest: {
    key: "l",
    mod: true,
    shift: true,
    inFields: true,
    label: "Jump to the latest message",
  },
  artifacts: {
    key: "a",
    mod: true,
    shift: true,
    inFields: true,
    label: "Open artifacts for this assistant",
  },
  prevTurn: { key: "ArrowUp", alt: true, label: "Scroll to the previous turn" },
  nextTurn: { key: "ArrowDown", alt: true, label: "Scroll to the next turn" },
  undo: { key: "z", mod: true, label: "Undo the last home change while its notice shows" },
  help: { key: "?", label: "Show keyboard shortcuts" },
};

export const applePlatform = () =>
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad|iPod/i.test(
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
      navigator.platform ||
      navigator.userAgent,
  );

const KEY_LABELS: Record<string, string> = {
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

/** How a shortcut reads on this platform: ⌘K on a Mac, Ctrl+K elsewhere. */
export function formatCombo(combo: Combo, apple = applePlatform()) {
  const key =
    combo.key === "1-9"
      ? "1–9"
      : (KEY_LABELS[combo.key] ?? (combo.key.length === 1 ? combo.key.toUpperCase() : combo.key));
  if (apple) {
    const parts = [combo.alt ? "⌥" : "", combo.shift ? "⇧" : "", combo.mod ? "⌘" : "", key];
    return parts.join("");
  }
  const parts: string[] = [];
  if (combo.mod) parts.push("Ctrl");
  if (combo.alt) parts.push("Alt");
  if (combo.shift) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}

/** Text fields, selects and editable regions, where plain keys belong to the person typing. */
export function isTypingTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  if (
    target.isContentEditable ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  )
    return true;
  if (!(target instanceof HTMLInputElement)) return false;
  return ![
    "button",
    "checkbox",
    "radio",
    "range",
    "color",
    "file",
    "submit",
    "reset",
    "image",
  ].includes(target.type);
}

type KeyEventLike = Pick<
  KeyboardEvent,
  "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "target" | "isComposing"
>;

/**
 * Whether a key event is this combo, and the digit for "1-9". Digits also match by physical key,
 * so layouts that need Shift for a digit still work. `?` ignores Shift, which typing it needs.
 */
export function matchCombo(
  event: KeyEventLike,
  combo: Combo,
  apple = applePlatform(),
): false | { digit?: number } {
  if (event.isComposing) return false;
  if (!!combo.alt !== event.altKey) return false;
  const mod = apple ? event.metaKey : event.ctrlKey;
  const otherMod = apple ? event.ctrlKey : event.metaKey;
  if (!!combo.mod !== mod || otherMod) return false;
  if (!combo.inFields && isTypingTarget(event.target)) return false;
  if (combo.key === "1-9") {
    const digit = /^[1-9]$/.test(event.key)
      ? Number(event.key)
      : /^Digit[1-9]$/.test(event.code)
        ? Number(event.code.slice(5))
        : 0;
    return digit ? { digit } : false;
  }
  if (combo.key !== "?" && !!combo.shift !== event.shiftKey) return false;
  return event.key.toLowerCase() === combo.key.toLowerCase() ? {} : false;
}

export type ShortcutHandlers = Partial<
  Record<ShortcutId, (match: { digit?: number }) => boolean | void>
>;

/**
 * The listener's shortcuts by lowercased `event.key`, in table order. "1-9" files under each digit,
 * and external bindings, which other listeners own, are left out. Built once, so a keystroke reads
 * one entry instead of scanning the table.
 */
export const shortcutsByKey: ReadonlyMap<string, readonly ShortcutId[]> = (() => {
  const index = new Map<string, ShortcutId[]>();
  for (const id of Object.keys(shortcuts) as ShortcutId[]) {
    const info = shortcuts[id];
    if (info.external) continue;
    const keys =
      info.key === "1-9" ? ["1", "2", "3", "4", "5", "6", "7", "8", "9"] : [info.key.toLowerCase()];
    for (const key of keys) index.set(key, [...(index.get(key) ?? []), id]);
  }
  return index;
})();

/**
 * The shortcuts a key event could be, cheapest check first. A digit typed with Shift on layouts
 * that need it still finds the pinned shortcut by its physical key.
 */
export function shortcutCandidates(event: Pick<KeyboardEvent, "key" | "code">) {
  const byKey = shortcutsByKey.get(event.key.toLowerCase());
  const digit = /^Digit[1-9]$/.test(event.code)
    ? shortcutsByKey.get(event.code.slice(5))
    : undefined;
  if (!digit || digit === byKey) return byKey;
  return byKey ? [...new Set([...byKey, ...digit])] : digit;
}

/**
 * One window listener for the app's shortcuts. A handler returning false declines, so the key
 * keeps its normal meaning, such as Cmd+Z undoing typing when no undo notice shows.
 * Modal dialogs other than the palette own the keyboard, so shortcuts wait until they close.
 * Plain typing never reaches the dialog query: a key that no shortcut matches returns first.
 */
export function useShortcuts(handlers: ShortcutHandlers) {
  const latest = useRef(handlers);
  useInsertionEffect(() => {
    latest.current = handlers;
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const candidates = shortcutCandidates(event);
      if (!candidates) return;
      for (const id of candidates) {
        const handler = latest.current[id];
        if (!handler) continue;
        const match = matchCombo(event, shortcuts[id]);
        if (!match) continue;
        // Only a key that is a shortcut pays for the DOM query.
        if (document.querySelector("dialog[open]:not(.command-palette)")) return;
        if (handler(match) === false) return;
        event.preventDefault();
        return;
      }
    };
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);
}
