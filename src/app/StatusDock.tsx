import type { ReactNode } from "react";
import { Icon } from "../components/Icon";
import { renderTurns } from "./render-turns";

/**
 * The notices above the composer, most pressing first: a send whose outcome is unknown, an
 * interrupted task to review before continuing, the connection, decisions waiting, then an update.
 */
export const dockPriority = {
  send: 0,
  interrupted: 1,
  connection: 2,
  decisions: 3,
  update: 4,
} as const;
export type DockKind = keyof typeof dockPriority;
export type DockItem = { id: string; kind: DockKind; node: ReactNode };

export function sortDock(items: readonly DockItem[]) {
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => dockPriority[a.item.kind] - dockPriority[b.item.kind] || a.index - b.index)
    .map((entry) => entry.item);
}

export function StatusDock({ items }: { items: readonly DockItem[] }) {
  if (!items.length) return null;
  return (
    <div className="status-dock mb-2.5 grid gap-2 empty:hidden [.view-dock_&]:mb-0 [&_.app-update]:m-0 [&_.connection-panel.compact]:max-h-[30dvh] [&_.connection-panel.compact]:rounded-xl [&_.connection-panel.compact]:border [&_.connection-panel.compact]:border-line [&_.connection-panel.compact]:py-2 [&_.connection-panel.compact]:pr-2 [&_.connection-panel.compact]:pl-3.5 [&_.interruption-review]:m-0 [&_.interruption-review]:min-h-[44px] [&_.interruption-review]:gap-2.5 [&_.interruption-review]:rounded-xl [&_.interruption-review]:border [&_.interruption-review]:border-attention [&_.interruption-review]:bg-raised [&_.interruption-review]:px-3 [&_.interruption-review]:py-2.5 [&_.interruption-review]:text-sm [&_.interruption-review]:text-ink [&_.notice]:m-0 [&_.notice]:rounded-xl [&_.notice]:px-3 [&_.notice]:py-2.5">
      {sortDock(items).map((item) => (
        <div key={item.id} className={`dock-item dock-${item.kind}`}>
          {item.node}
        </div>
      ))}
    </div>
  );
}

/** Waiting approvals, questions and secure requests in the open chat, counted in Today's words. */
export function DecisionsNotice({
  count,
  onReview,
  disconnected = false,
}: {
  count: number;
  onReview: () => void;
  disconnected?: boolean;
}) {
  return (
    <div className="dock-row dock-decisions-row flex items-center gap-2.5 rounded-xl border border-attention bg-raised py-2 pr-2 pl-3.5 text-[0.8125rem] [&>.icon]:text-attention">
      <Icon name="bell" size={17} />
      <span className="min-w-0 flex-1">
        <strong>{count === 1 ? "1 thing needs you" : `${count} things need you`}</strong>
      </span>
      <button
        type="button"
        className={`min-h-11 min-w-20 shrink-0 px-3.5 py-1.5 text-[0.8125rem]${disconnected ? "" : " primary"}`}
        onClick={onReview}
      >
        Review
      </button>
    </div>
  );
}

/** Scrolls the first waiting decision into view and moves focus to it. W1 marks the cards with data-attention-id. */
export function reviewFirstDecision(root: ParentNode = document) {
  const card =
    root.querySelector<HTMLElement>("[data-attention-id]") ??
    root.querySelector<HTMLElement>(
      ".transcript .approval-card, .transcript .action-confirmation-card",
    );
  if (!card) return false;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const transcript = card.closest(".transcript");
  if (transcript) renderTurns(transcript);
  card.scrollIntoView?.({ block: "center", behavior: reduced ? "auto" : "smooth" });
  // The card itself takes focus, so a screen reader reads what is being decided before its buttons.
  if (!card.hasAttribute("tabindex")) card.setAttribute("tabindex", "-1");
  card.focus({ preventScroll: true });
  return true;
}
