import { useId } from "react";
import { Icon } from "../components/Icon";
import { Button } from "../components/ui/button";
import { Dialog } from "../components/ui/dialog";
import { formatCombo, shortcuts, type ShortcutId } from "./shortcuts";
import { useEnterSends } from "./enter-key";

const order: ShortcutId[] = [
  "palette",
  "pinned",
  "find",
  "focusComposer",
  "jumpLatest",
  "artifacts",
  "prevTurn",
  "nextTurn",
  "stop",
  "undo",
  "help",
];
/** What Enter does depends on the device's pointers. See enter-key.ts. */
const composerKeys = (enterSends: boolean): [string, string][] => [
  ...(enterSends
    ? ([
        ["Enter", "Send your message"],
        ["Shift+Enter", "Start a new line"],
      ] as [string, string][])
    : ([["Enter", "Start a new line"]] as [string, string][])),
  ["Ctrl+Enter or ⌘Enter", "Send your message"],
  ["↑", "Recall your earlier messages from an empty composer"],
  ["↓", "Move forward, then back to your draft"],
  ["Esc", "Leave recall and restore your draft"],
];

export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const titleId = useId();
  const enterSends = useEnterSends();
  const row = ([keys, label]: [string, string]) => (
    <div
      className="shortcut-row flex min-h-[46px] items-center justify-between gap-4 border-b border-line px-4 py-2 last:border-b-0"
      key={`${keys} ${label}`}
    >
      <dt className="text-sm">{label}</dt>
      <dd className="m-0 shrink-0">
        <kbd>{keys}</kbd>
      </dd>
    </div>
  );
  return (
    <Dialog
      className="settings-sheet shortcuts-dialog"
      aria-labelledby={titleId}
      onCancel={onClose}
      onClose={onClose}
    >
      <header className="sheet-header">
        <Button className="sheet-close" aria-label="Close keyboard shortcuts" onClick={onClose}>
          <Icon name="close" />
        </Button>
        <h2 id={titleId}>Keyboard shortcuts</h2>
      </header>
      {/* Nothing in here takes focus, so the list itself does, or a keyboard could not scroll it. */}
      {/* oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- No interactive controls live inside this dialog body, so it takes focus for keyboard scrolling (WCAG 2.1.1). */}
      <div className="sheet-body pb-5" role="group" aria-labelledby={titleId} tabIndex={0}>
        <h3 className="shortcut-heading mx-4 mt-1 mb-2 text-[0.8125rem] font-medium text-muted-text">
          Anywhere
        </h3>
        <dl className="shortcut-list m-0 mb-5 overflow-hidden rounded-[18px] bg-raised">
          {order.map((id) => row([formatCombo(shortcuts[id]), shortcuts[id].label]))}
        </dl>
        <h3 className="shortcut-heading mx-4 mt-1 mb-2 text-[0.8125rem] font-medium text-muted-text">
          In the composer
        </h3>
        {!enterSends && (
          <p className="shortcut-note mx-4 mt-0 mb-2.5 text-[0.8125rem] leading-[1.45] text-muted-text">
            On this touch screen, Return starts a new line and the Send button sends. A keyboard
            without a trackpad does the same, so send from it with Ctrl+Enter or ⌘Enter. With a
            mouse or trackpad, Enter sends.
          </p>
        )}
        <dl className="shortcut-list m-0 mb-5 overflow-hidden rounded-[18px] bg-raised">
          {composerKeys(enterSends).map(row)}
        </dl>
      </div>
    </Dialog>
  );
}
