/** How long the app has to move focus itself, as a closing dialog does, before focus counts as lost. */
const GRACE_MS = 50;
/** What a person, or a screen reader, can be put back at when the control they used is gone. */
const PLACES =
  "li,article,fieldset,form,section,dialog,main,[role=group],[role=region],[role=dialog],[role=article]";
const TYPED = "textarea,input:not([type=checkbox],[type=radio],[type=button],[type=submit])";

/** The control that last had focus, and the places around it, nearest first. */
let held: { control: HTMLElement; places: HTMLElement[] } | undefined;
let byKeyboard = false;

const nowhere = () => !document.activeElement || document.activeElement === document.body;
/** Focusing a text field raises a phone's keyboard, so only someone at a keyboard is sent to one. */
const welcome = (element: HTMLElement) => byKeyboard || !element.matches(TYPED);

/** Focuses `element`, and says whether it took. One that is hidden or inert does not. */
const focus = (element: HTMLElement) => {
  element.focus({ preventScroll: true });
  return document.activeElement === element;
};

/**
 * A ref for the control that stands in for one its own press removed, such as Stop recording for
 * Record voice. It takes focus as it appears, but only when that focus would otherwise be lost. While
 * the removed control's own row is still there, only a control in that row stands in for it.
 */
export const takesLostFocus = (element: HTMLElement | null) => {
  if (!element || !held || held.control.isConnected || !nowhere() || !welcome(element)) return;
  const row = held.places[0];
  if (!row?.isConnected || row.contains(element)) focus(element);
};

function goTo(selector: string): boolean {
  const next = document.querySelector<HTMLElement>(selector);
  if (!next || next.matches(":disabled") || !welcome(next)) return false;
  return focus(next);
}

function restore() {
  if (!held || !nowhere()) return;
  const { control, places } = held;
  if (control.isConnected) {
    // A control that is busy gets focus back once it can be used again. One that names where to go
    // next, such as Send, is finished with.
    if (!control.matches(":disabled")) control.focus({ preventScroll: true });
    else if (control.dataset.focusNext) goTo(control.dataset.focusNext);
    return;
  }
  held = undefined;
  const left = places.filter((item) => item.isConnected);
  const named = left[0]?.closest<HTMLElement>("[data-focus-next]")?.dataset.focusNext;
  if (named && goTo(named)) return;
  // The place itself, not a control in it, so a repeated Enter cannot press something else.
  for (const place of left) {
    const own = place.hasAttribute("tabindex");
    if (!own) place.tabIndex = -1;
    const took = focus(place);
    const tidy = () => place.removeAttribute("tabindex");
    if (!own && took) place.addEventListener("blur", tidy, { once: true });
    else if (!own) tidy();
    if (took) return;
  }
}

/**
 * Keeps someone at a keyboard or screen reader where they were. Browsers drop focus to the top of the
 * page when the focused control is removed or disabled, as most buttons that finish or start something
 * are. A control that comes back gets focus again. For one that is gone, focus moves to the nearest
 * place still on the page, or to what `data-focus-next` on or around that place selects. A control
 * with its own `data-focus-next` hands focus on as soon as it is disabled.
 */
export function keepFocus() {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = () => {
    if (!held || !nowhere() || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      restore();
    }, GRACE_MS);
  };
  const focused = ({ target }: FocusEvent) => {
    if (!(target instanceof HTMLElement)) return;
    const places: HTMLElement[] = [];
    for (let at = target.parentElement; at; at = at.parentElement)
      if (at.matches(PLACES)) places.push(at);
    held = { control: target, places };
  };
  const left = ({ target }: FocusEvent) =>
    // By then a control that was removed or disabled is, and one left on purpose is not.
    queueMicrotask(() => {
      if (
        held?.control === target &&
        document.activeElement !== target &&
        held?.control.isConnected &&
        !held.control.matches(":disabled")
      )
        held = undefined;
      // A browser may take focus from a disabled control only after the page has changed.
      else check();
    });
  const pressed = () => {
    byKeyboard = false;
    if (nowhere()) held = undefined;
  };
  const typed = () => {
    byKeyboard = true;
  };
  const watcher = new MutationObserver(check);
  document.addEventListener("focusin", focused);
  document.addEventListener("focusout", left);
  document.addEventListener("pointerdown", pressed, true);
  document.addEventListener("keydown", typed, true);
  watcher.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  return () => {
    clearTimeout(timer);
    held = undefined;
    watcher.disconnect();
    document.removeEventListener("focusin", focused);
    document.removeEventListener("focusout", left);
    document.removeEventListener("pointerdown", pressed, true);
    document.removeEventListener("keydown", typed, true);
  };
}
