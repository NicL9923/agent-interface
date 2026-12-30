import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useInsertionEffect,
  useRef,
  useState,
} from "react";
import type { ComponentProps, RefObject } from "react";
import { OverlayContainerContext } from "../../lib/overlay-container";
import { cn } from "../../lib/utils";

/** Shared Tailwind v4 classes for `.settings-group` / `.settings-row` lists (used in sheets & BotSettings index). */
export const SETTINGS_ROWS_CLASS = [
  "[&_.settings-group]:m-0 [&_.settings-group]:mb-[22px] [&_.settings-group]:overflow-hidden [&_.settings-group]:rounded-[18px] [&_.settings-group]:bg-raised",
  "[&_.settings-group.settings-row]:mb-[22px] [&_.settings-group.settings-row]:bg-raised",
  "[&_.settings-heading]:m-0 [&_.settings-heading]:mb-2 [&_.settings-heading]:px-4 [&_.settings-heading]:text-[0.8125rem] [&_.settings-heading]:font-medium [&_.settings-heading]:text-muted-text",
  "[&_.settings-heading-row]:flex [&_.settings-heading-row]:items-center [&_.settings-heading-row]:justify-between [&_.settings-heading-row]:gap-2",
  "[&_.settings-footnote]:mx-4 [&_.settings-footnote]:-mt-3.5 [&_.settings-footnote]:mb-[22px] [&_.settings-footnote]:text-xs [&_.settings-footnote]:leading-[1.5] [&_.settings-footnote]:text-muted-text [&_.settings-footnote_.form-error]:text-danger [&_.settings-footnote.form-error]:border-0 [&_.settings-footnote.form-error]:bg-transparent [&_.settings-footnote.form-error]:p-0 [&_.settings-footnote.form-error]:text-danger",
  "[&_.settings-intro]:mx-4 [&_.settings-intro]:mt-0 [&_.settings-intro]:mb-3.5 [&_.settings-intro]:text-[0.8125rem] [&_.settings-intro]:leading-[1.5] [&_.settings-intro]:text-muted-text",
  "[&_.settings-row]:m-0 [&_.settings-row]:flex [&_.settings-row]:min-h-[54px] [&_.settings-row]:w-full [&_.settings-row]:flex-row [&_.settings-row]:items-center [&_.settings-row]:gap-3 [&_.settings-row]:rounded-none [&_.settings-row]:border-0 [&_.settings-row]:bg-transparent [&_.settings-row]:px-4 [&_.settings-row]:py-2.5 [&_.settings-row]:text-left [&_.settings-row]:text-[0.9375rem] [&_.settings-row]:text-ink phone:[&_.settings-row]:min-h-14 phone:[&_.settings-row]:text-base",
  "[&_.settings-row+.settings-row]:shadow-[inset_0_1px_var(--line)] [&_.settings-row+.settings-row-group]:shadow-[inset_0_1px_var(--line)]",
  "[&_button.settings-row:hover:enabled]:bg-[color-mix(in_srgb,var(--accent-soft)_45%,transparent)]",
  "[&_.settings-row.danger]:text-danger",
  "[&_.settings-row_select]:w-auto [&_.settings-row_select]:max-w-[55%] [&_.settings-row_select]:border-0 [&_.settings-row_select]:bg-transparent [&_.settings-row_select]:px-1 [&_.settings-row_select]:py-1.5 [&_.settings-row_select]:text-right [&_.settings-row_select]:text-muted-text [&_.settings-row_select]:[text-align-last:right]",
  "[&_.settings-row_input[type='time']]:w-auto [&_.settings-row_input[type='time']]:max-w-[55%] [&_.settings-row_input[type='time']]:border-0 [&_.settings-row_input[type='time']]:bg-transparent [&_.settings-row_input[type='time']]:px-1 [&_.settings-row_input[type='time']]:py-1.5 [&_.settings-row_input[type='time']]:text-right [&_.settings-row_input[type='time']]:text-muted-text [&_.settings-row_input[type='time']]:[text-align-last:right]",
  "[&_.row-text]:grid [&_.row-text]:min-w-0 [&_.row-text]:flex-1 [&_.row-text]:gap-0.5 [&_.row-text_small]:text-xs [&_.row-text_small]:text-muted-text",
  "[&_.row-label]:min-w-0 [&_.row-label]:flex-1 [&_.row-label]:[overflow-wrap:anywhere]",
  "[&_.row-icon]:relative [&_.row-icon]:grid [&_.row-icon]:w-[22px] [&_.row-icon]:place-items-center [&_.row-icon]:text-muted-text",
  "[&_.row-status]:absolute [&_.row-status]:-top-0.5 [&_.row-status]:-right-[3px] [&_.row-status]:h-2 [&_.row-status]:w-2 [&_.row-status]:rounded-full [&_.row-status]:bg-brand [&_.row-status]:shadow-[0_0_0_2px_var(--raised)] [&_.row-status.attention]:bg-attention",
  "[&_.row-chevron]:shrink-0 [&_.row-chevron]:text-muted-text",
  "[&_.bot-choice]:cursor-pointer",
  "[&_.section-add_input]:min-h-[38px] [&_.section-add_input]:flex-1 [&_.section-add_input]:rounded-[10px] [&_.section-add_input]:border [&_.section-add_input]:border-line [&_.section-add_input]:bg-surface [&_.section-add_input]:px-3 [&_.section-add_input]:py-2 [&_.section-add_input]:text-[inherit] [&_.section-add_input[aria-invalid='true']]:border-danger [&_.section-add_button]:shrink-0 [&_.section-add_button]:rounded-full [&_.section-add_button]:px-4 [&_.section-add_button]:py-2",
].join(" ");

/** Shared Tailwind v4 classes for `.settings-sheet` native top-layer dialogs. (Shadow owned by motion.css.) */
const SETTINGS_SHEET_CLASS = [
  "m-auto max-h-[min(860px,calc(100dvh-40px))] w-[min(480px,calc(100vw-32px))] overflow-hidden rounded-[26px] border border-line bg-surface p-0 text-ink open:flex open:flex-col backdrop:bg-[#101a1480] backdrop:backdrop-blur-[3px] motion-reduce:open:animate-none",
  "phone:inset-x-2 phone:top-[max(10px,env(safe-area-inset-top))] phone:bottom-0 phone:m-0 phone:h-auto phone:max-h-none phone:w-auto phone:max-w-none phone:rounded-t-[30px] phone:rounded-b-none phone:border-b-0",
  "[&_.sheet-header]:relative [&_.sheet-header]:grid [&_.sheet-header]:min-h-16 [&_.sheet-header]:shrink-0 [&_.sheet-header]:place-items-center [&_.sheet-header]:px-16 [&_.sheet-header]:py-3 [&_.sheet-header_h2]:m-0 [&_.sheet-header_h2]:text-center [&_.sheet-header_h2]:text-[1.0625rem] [&_.sheet-header_h2]:outline-none",
  "[&_.sheet-close]:absolute [&_.sheet-close]:top-2.5 [&_.sheet-close]:left-3 [&_.sheet-close]:grid [&_.sheet-close]:h-[44px] [&_.sheet-close]:w-[44px] [&_.sheet-close]:place-items-center [&_.sheet-close]:rounded-full [&_.sheet-close]:bg-raised [&_.sheet-close]:p-0 [&_.sheet-close:hover:enabled]:bg-accent-soft",
  "[&_.sheet-body]:overflow-auto [&_.sheet-body]:overscroll-contain [&_.sheet-body]:px-[18px] [&_.sheet-body]:pt-1 [&_.sheet-body]:pb-[max(24px,env(safe-area-inset-bottom))] phone:[&_.sheet-body]:px-3.5",
  "[&_input[role='switch']]:relative [&_input[role='switch']]:m-0 [&_input[role='switch']]:h-[31px] [&_input[role='switch']]:w-[51px] [&_input[role='switch']]:shrink-0 [&_input[role='switch']]:cursor-pointer [&_input[role='switch']]:appearance-none [&_input[role='switch']]:rounded-full [&_input[role='switch']]:border-0 [&_input[role='switch']]:bg-line [&_input[role='switch']]:p-0 [&_input[role='switch']]:transition-[background-color] [&_input[role='switch']]:duration-180 [&_input[role='switch']]:motion-reduce:transition-none",
  "[&_input[role='switch']]:after:absolute [&_input[role='switch']]:after:top-0.5 [&_input[role='switch']]:after:left-0.5 [&_input[role='switch']]:after:h-[27px] [&_input[role='switch']]:after:w-[27px] [&_input[role='switch']]:after:rounded-full [&_input[role='switch']]:after:bg-white [&_input[role='switch']]:after:shadow-[0_2px_5px_#0003] [&_input[role='switch']]:after:transition-transform [&_input[role='switch']]:after:duration-180 [&_input[role='switch']]:after:content-[''] [&_input[role='switch']]:after:motion-reduce:transition-none",
  "[&_input[role='switch']:checked]:bg-brand [&_input[role='switch']:checked]:after:translate-x-5 [&_input[role='switch']:disabled]:cursor-not-allowed [&_input[role='switch']:disabled]:opacity-45",
  "[&_input.choice-check]:relative [&_input.choice-check]:m-0 [&_input.choice-check]:h-6 [&_input.choice-check]:w-6 [&_input.choice-check]:shrink-0 [&_input.choice-check]:cursor-pointer [&_input.choice-check]:appearance-none [&_input.choice-check]:rounded-full [&_input.choice-check]:border-[1.5px] [&_input.choice-check]:border-line [&_input.choice-check]:bg-transparent [&_input.choice-check]:p-0",
  "[&_input.choice-check:checked]:border-brand [&_input.choice-check:checked]:bg-brand [&_input.choice-check:checked]:after:absolute [&_input.choice-check:checked]:after:top-[3px] [&_input.choice-check:checked]:after:left-[7px] [&_input.choice-check:checked]:after:h-[11px] [&_input.choice-check:checked]:after:w-1.5 [&_input.choice-check:checked]:after:rotate-45 [&_input.choice-check:checked]:after:border-r-2 [&_input.choice-check:checked]:after:border-b-2 [&_input.choice-check:checked]:after:border-surface [&_input.choice-check:checked]:after:content-['']",
  SETTINGS_ROWS_CLASS,
].join(" ");

export type DialogFocusTarget =
  | string
  | HTMLElement
  | RefObject<HTMLElement | null>
  | (() => HTMLElement | null);
export type DialogProps = Omit<ComponentProps<"dialog">, "open"> & {
  /** Defaults to open for conditionally mounted sheets. False keeps contents mounted. */
  open?: boolean | undefined;
  initialFocus?: DialogFocusTarget | undefined;
  fallbackFocus?: DialogFocusTarget | undefined;
};

function target(value: DialogFocusTarget | undefined, scope: ParentNode): HTMLElement | null {
  if (typeof value === "string") return scope.querySelector<HTMLElement>(value);
  if (typeof value === "function") return value();
  if (value && "current" in value) return value.current;
  return value ?? null;
}

function usable(element: HTMLElement | null): element is HTMLElement {
  return (
    !!element?.isConnected &&
    element !== element.ownerDocument.body &&
    !element.closest("[inert], [hidden], [aria-hidden='true']") &&
    !element.matches(":disabled")
  );
}

function focus(element: HTMLElement | null) {
  if (!usable(element)) return;
  const needsTabIndex = element.tabIndex < 0 && !element.hasAttribute("tabindex");
  if (needsTabIndex) element.setAttribute("tabindex", "-1");
  element.focus({ preventScroll: true });
  if (needsTabIndex) element.removeAttribute("tabindex");
}

/** Native top-layer dialog, with one lifecycle for mounted and persistent sheets. */
export const Dialog = forwardRef<HTMLDialogElement, DialogProps>(function Dialog(
  { open = true, initialFocus, fallbackFocus, onClose, children, ...props },
  ref,
) {
  const [element, setElement] = useState<HTMLDialogElement | null>(null);
  const previous = useRef<HTMLElement | null>(null);
  const options = useRef({ initialFocus, fallbackFocus });
  useInsertionEffect(() => {
    options.current = { initialFocus, fallbackFocus };
  });
  useImperativeHandle(ref, () => element!, [element]);

  function restoreFocus(dialog: HTMLDialogElement) {
    const document = dialog.ownerDocument;
    const remaining = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog[open]"))
      .filter((item) => item !== dialog)
      .at(-1);
    const requested = previous.current;
    const allowed = usable(requested) && (!remaining || remaining.contains(requested));
    const fallback = target(options.current.fallbackFocus, remaining ?? document);
    if (allowed) focus(requested);
    else if (usable(fallback) && (!remaining || remaining.contains(fallback))) focus(fallback);
    else focus(remaining ?? document.querySelector<HTMLElement>("main, [role='main']"));
    previous.current = null;
  }

  useEffect(() => {
    if (!element) return;
    if (!open) {
      if (element.open) {
        element.close();
        restoreFocus(element);
      }
      return;
    }
    let waiting: MutationObserver | undefined;
    const present = () => {
      previous.current =
        element.ownerDocument.activeElement instanceof HTMLElement
          ? element.ownerDocument.activeElement
          : null;
      element.showModal();
      focus(target(options.current.initialFocus, element));
    };
    if (!element.open) {
      // A dialog inside another sits above it in the top layer only if it opens after it, and React
      // runs a child's effect first. Mounted together, as Settings opened at its sign-out question
      // does, the inner one would open first and land underneath. So it waits for the outer one.
      const outer = element.parentElement?.closest("dialog");
      if (outer && !outer.open) {
        waiting = new MutationObserver(() => {
          // An outer dialog that opened and closed again before this ran is not open to sit above; wait for its next opening.
          if (!outer.open) return;
          waiting?.disconnect();
          present();
        });
        waiting.observe(outer, { attributes: true, attributeFilter: ["open"] });
      } else present();
    }
    return () => {
      waiting?.disconnect();
      if (element.open) element.close();
      if (previous.current) restoreFocus(element);
    };
  }, [element, open]);

  const isSheet = props.className?.split(/\s+/).includes("settings-sheet");
  return (
    <OverlayContainerContext value={element}>
      <dialog
        {...props}
        className={isSheet ? cn(SETTINGS_SHEET_CLASS, props.className) : props.className}
        ref={setElement}
        onClose={(event) => {
          // StrictMode can queue close before immediately reopening the same node.
          if (event.currentTarget.open) return;
          onClose?.(event);
          // A guarded editor may reopen after a noncancelable native dismissal.
          if (event.currentTarget.open) return;
          if (previous.current) restoreFocus(event.currentTarget);
        }}
      >
        {children}
      </dialog>
    </OverlayContainerContext>
  );
});
